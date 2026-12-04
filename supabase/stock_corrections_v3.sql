begin;

create table public.stock_correction_log (
  request_id uuid primary key,
  actor_id uuid not null,
  payload jsonb not null,
  before_entry jsonb,
  after_entry jsonb,
  recorded_at timestamptz not null default clock_timestamp()
);
alter table public.stock_correction_log enable row level security;
revoke all on public.stock_correction_log from public, anon, authenticated;

create function public.correct_stock_entry(
  p_request_id uuid, p_entry_id uuid, p_delete boolean,
  p_tx_type text, p_qty numeric, p_memo text, p_created_at timestamptz, p_is_b_grade boolean
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  input jsonb := jsonb_build_array(p_entry_id,p_delete,p_tx_type,p_qty,p_memo,p_created_at,p_is_b_grade);
  audit public.stock_correction_log%rowtype;
  old_entry public.stock_transactions%rowtype;
  new_entry public.stock_transactions%rowtype;
  part_key uuid;
  total numeric;
  b_stock numeric;
  old_delta numeric;
  new_delta numeric := 0;
  next_total numeric;
  next_b numeric;
begin
  if actor is null or not public.is_admin() then
    raise exception using errcode='42501', message='Admin required';
  end if;
  if p_request_id is null or p_entry_id is null or p_delete is null or
     (not p_delete and (p_tx_type is null or p_tx_type not in ('IN','OUT') or
      p_qty is null or not (p_qty > 0 and p_qty < 10000000000) or round(p_qty,2) <> p_qty or
      p_created_at is null or p_is_b_grade is null)) then
    raise exception using errcode='22023', message='Invalid correction';
  end if;

  insert into public.stock_correction_log(request_id,actor_id,payload)
  values (p_request_id,actor,input) on conflict do nothing;
  select * into strict audit from public.stock_correction_log where request_id=p_request_id;
  if audit.actor_id <> actor or audit.payload <> input then
    raise exception using errcode='23505', message='Correction conflict';
  end if;
  if audit.before_entry is not null then return jsonb_build_object('ok',true); end if;

  select part_id into part_key from public.stock_transactions where id=p_entry_id;
  select current_stock into total from public.parts where id=part_key for update;
  select * into old_entry from public.stock_transactions where id=p_entry_id for update;
  if not found or total is null then raise exception 'Entry not found'; end if;
  if old_entry.tx_type='ADJUST' then raise exception 'Protected entry'; end if;

  -- Historical conversions have no pair ID. Refuse ambiguous one-sided edits.
  if (old_entry.is_b_grade and old_entry.tx_type='IN' and
      coalesce(old_entry.memo,'') like '%B급 분류 자동 입고')
     or (old_entry.tx_type='OUT' and not old_entry.is_b_grade and exists (
       select 1 from public.stock_transactions t
       where t.part_id=part_key and t.is_b_grade and t.tx_type='IN'
         and t.qty=old_entry.qty and t.created_by is not distinct from old_entry.created_by
         and (t.created_at at time zone 'Asia/Seoul')::date=(old_entry.created_at at time zone 'Asia/Seoul')::date
         and coalesce(t.memo,'') like '%B급 분류 자동 입고'
     )) then raise exception 'Linked reclassification'; end if;

  select coalesce(sum(case tx_type when 'IN' then qty when 'OUT' then -qty else 0 end),0)
    into b_stock from public.stock_transactions where part_id=part_key and is_b_grade;
  old_delta := case when old_entry.tx_type='IN' then old_entry.qty else -old_entry.qty end;
  if not p_delete then new_delta := case when p_tx_type='IN' then p_qty else -p_qty end; end if;
  next_total := total-old_delta+new_delta;
  next_b := b_stock-case when old_entry.is_b_grade then old_delta else 0 end
    +case when not p_delete and p_is_b_grade then new_delta else 0 end;
  if next_total < least(total,0) or next_b < least(b_stock,0)
     or next_total-next_b < least(total-b_stock,0) then
    raise exception 'Correction would reduce insufficient stock';
  end if;

  update public.parts set current_stock=next_total where id=part_key;
  if p_delete then
    delete from public.stock_transactions where id=p_entry_id;
  else
    update public.stock_transactions set tx_type=p_tx_type,qty=p_qty,memo=p_memo,
      created_at=p_created_at,is_b_grade=p_is_b_grade where id=p_entry_id returning * into new_entry;
  end if;
  update public.stock_correction_log
     set before_entry=to_jsonb(old_entry),after_entry=case when p_delete then null else to_jsonb(new_entry) end
     where request_id=p_request_id;
  return jsonb_build_object('ok',true);
end;
$$;

revoke execute on function public.correct_stock_entry(uuid,uuid,boolean,text,numeric,text,timestamptz,boolean) from public,anon;
grant execute on function public.correct_stock_entry(uuid,uuid,boolean,text,numeric,text,timestamptz,boolean) to authenticated;
revoke update,delete on public.stock_transactions from public,anon,authenticated;

commit;
