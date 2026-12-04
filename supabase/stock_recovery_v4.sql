begin;

create function public.stock_correction_result(p_request_id uuid)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception using errcode='42501', message='Admin required';
  end if;
  return (select jsonb_build_object('ok',true)
    from public.stock_correction_log
    where request_id=p_request_id and actor_id=auth.uid() and before_entry is not null);
end;
$$;
revoke execute on function public.stock_correction_result(uuid) from public,anon;
grant execute on function public.stock_correction_result(uuid) to authenticated;

create table public.stock_reclassification_entries (
  entry_id uuid primary key references public.stock_transactions(id) on delete cascade,
  request_id uuid not null references public.stock_operation_requests(request_id),
  direction text not null check (direction in ('IN','OUT')),
  unique(request_id,direction)
);
alter table public.stock_reclassification_entries enable row level security;
revoke all on public.stock_reclassification_entries from public,anon,authenticated;

create function public.link_stock_reclassification_entry()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  request_key uuid := nullif(current_setting('inventory.reclassification_request',true),'')::uuid;
begin
  if request_key is not null and exists (
    select 1 from public.stock_operation_requests
    where request_id=request_key and actor_id=auth.uid() and result is null
      and payload->>6='true'
  ) then
    insert into public.stock_reclassification_entries(entry_id,request_id,direction)
    values (new.id,request_key,new.tx_type);
  end if;
  return new;
end;
$$;
revoke execute on function public.link_stock_reclassification_entry() from public,anon,authenticated;
create trigger link_stock_reclassification_entry after insert on public.stock_transactions
for each row execute function public.link_stock_reclassification_entry();

alter function public.save_stock_operation(uuid,uuid,text,numeric,text,date,boolean,boolean)
rename to save_stock_operation_v2_internal;
revoke execute on function public.save_stock_operation_v2_internal(uuid,uuid,text,numeric,text,date,boolean,boolean)
from public,anon,authenticated;

create function public.save_stock_operation(
  p_request_id uuid,p_part_id uuid,p_tx_type text,p_qty numeric,
  p_memo text,p_work_date date,p_is_b_grade boolean,p_reclassify boolean
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  response jsonb;
begin
  perform set_config('inventory.reclassification_request',
    coalesce(case when p_reclassify then p_request_id::text end,''),true);
  response := public.save_stock_operation_v2_internal(
    p_request_id,p_part_id,p_tx_type,p_qty,p_memo,p_work_date,p_is_b_grade,p_reclassify);
  perform set_config('inventory.reclassification_request','',true);
  return response;
end;
$$;
revoke execute on function public.save_stock_operation(uuid,uuid,text,numeric,text,date,boolean,boolean) from public,anon;
grant execute on function public.save_stock_operation(uuid,uuid,text,numeric,text,date,boolean,boolean) to authenticated;

commit;
