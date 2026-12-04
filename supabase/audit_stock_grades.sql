-- Read-only. Positive unallocated stock can be legitimate legacy opening stock.
with ledger as (
  select part_id,
    sum(case tx_type when 'IN' then qty when 'OUT' then -qty else 0 end) as net_stock,
    sum(case when is_b_grade and tx_type='IN' then qty
             when is_b_grade and tx_type='OUT' then -qty else 0 end) as b_stock
  from public.stock_transactions group by part_id
)
select p.id, p.item_number, p.current_stock,
  p.current_stock-coalesce(l.b_stock,0) as normal_stock,
  coalesce(l.b_stock,0) as b_stock,
  p.current_stock-coalesce(l.net_stock,0) as stock_outside_in_out_ledger
from public.parts p left join ledger l on l.part_id=p.id
where p.current_stock < 0 or coalesce(l.b_stock,0) < 0
   or p.current_stock < coalesce(l.b_stock,0)
   or p.current_stock <> coalesce(l.net_stock,0)
order by p.item_number,p.id;
