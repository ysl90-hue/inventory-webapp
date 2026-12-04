begin;

create table public.stock_operation_requests (
  request_id uuid primary key,
  actor_id uuid not null,
  payload jsonb not null,
  result jsonb
);
alter table public.stock_operation_requests enable row level security;
revoke all on public.stock_operation_requests from public, anon, authenticated;

create function public.stock_work_date(p_instant timestamptz)
returns date language sql immutable strict set search_path = ''
as $$
  select ((p_instant at time zone 'Asia/Seoul') - interval '7 hours')::date
$$;

create function public.save_stock_operation(
  p_request_id uuid, p_part_id uuid, p_tx_type text, p_qty numeric,
  p_memo text, p_work_date date, p_is_b_grade boolean, p_reclassify boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  operation public.stock_operation_requests%rowtype;
  input jsonb := jsonb_build_array(p_part_id,p_tx_type,p_qty,p_memo,p_work_date,p_is_b_grade,p_reclassify);
  total numeric;
  b_stock numeric;
  available numeric;
  work_date date;
  work_time timestamptz;
  response jsonb;
begin
  if actor is null then raise exception using errcode='42501', message='Authentication required'; end if;
  if p_request_id is null or p_part_id is null or p_tx_type is null or p_tx_type not in ('IN','OUT')
     or p_qty is null or not (p_qty > 0 and p_qty < 10000000000)
     or round(p_qty, 2) <> p_qty or p_is_b_grade is null or p_reclassify is null
     or (p_reclassify and (p_tx_type <> 'OUT' or p_is_b_grade)) then
    raise exception using errcode='22023', message='Invalid stock operation';
  end if;

  insert into public.stock_operation_requests(request_id,actor_id,payload)
  values (p_request_id,actor,input) on conflict do nothing;
  select * into strict operation from public.stock_operation_requests where request_id=p_request_id;
  if operation.actor_id <> actor or operation.payload <> input then
    raise exception using errcode='23505', message='Stock request conflict';
  end if;
  if operation.result is not null then return operation.result; end if;

  select current_stock into total from public.parts where id=p_part_id for update;
  if not found then raise exception 'Part not found'; end if;
  if p_tx_type='OUT' then
    select coalesce(sum(case tx_type when 'IN' then qty when 'OUT' then -qty else 0 end),0)
    into b_stock from public.stock_transactions where part_id=p_part_id and is_b_grade;
    available := case when p_is_b_grade then b_stock else total-b_stock end;
    if available < p_qty or total < p_qty then
      raise exception 'Insufficient stock: %', case when p_is_b_grade then 'B_GRADE' else 'NORMAL' end;
    end if;
  end if;

  work_date := coalesce(p_work_date, public.stock_work_date(clock_timestamp()));
  work_time := work_date::timestamp at time zone 'Asia/Seoul';
  perform public.apply_stock_transaction_by_part(p_part_id,p_tx_type,p_qty,p_memo,work_time,p_is_b_grade);
  if p_reclassify then
    perform public.apply_stock_transaction_by_part(
      p_part_id,'IN',p_qty,concat_ws(' / ',nullif(p_memo,''),'B급 분류 자동 입고'),work_time,true
    );
  end if;
  response := jsonb_build_object('ok',true,'workDate',work_date,'reclassifiedToBGrade',p_reclassify);
  update public.stock_operation_requests set result=response where request_id=p_request_id;
  return response;
end;
$$;

create function public.stock_operation_result(p_request_id uuid)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select result from public.stock_operation_requests
  where request_id=p_request_id and actor_id=auth.uid()
$$;

revoke execute on function public.save_stock_operation(uuid,uuid,text,numeric,text,date,boolean,boolean) from public,anon;
revoke execute on function public.stock_operation_result(uuid) from public,anon;
grant execute on function public.save_stock_operation(uuid,uuid,text,numeric,text,date,boolean,boolean) to authenticated;
grant execute on function public.stock_operation_result(uuid) to authenticated;
revoke execute on function public.apply_stock_transaction_by_part(uuid,text,numeric,text,timestamptz,boolean) from public,anon,authenticated;
revoke insert on public.stock_transactions from public,anon,authenticated;
revoke update,delete on public.stock_transactions from public,anon;
-- Transaction edits remain available to admins through the existing policy.
drop policy if exists "stock tx update authenticated" on public.stock_transactions;
create policy "stock tx update admin only" on public.stock_transactions for update to authenticated
using (public.is_admin()) with check (public.is_admin());
drop policy if exists "profiles insert self" on public.profiles;
drop policy if exists "profiles update self" on public.profiles;

commit;
