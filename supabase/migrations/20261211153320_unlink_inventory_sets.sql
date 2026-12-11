create function public.dp_unlink_inventory_set(p_set_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  stock public.inventory_items%rowtype;
begin
  perform dp_inventory_private.require_inventory_manager();
  select * into stock from public.inventory_items where id = p_set_id for update;
  if not exists (select 1 from public.inventory_set_components where set_id = p_set_id) then
    raise exception 'Inventory set not found';
  end if;
  if exists (select 1 from public.sales_order_items
      where inventory_item_id = p_set_id and fulfillment_method = 'Inventory' and posted_out_quantity < quantity) then
    raise exception 'This set is still allocated to a sales order. Complete or remove the allocation before unlinking.';
  end if;
  if stock.quantity_damaged + stock.quantity_nailed_down > 0 then
    raise exception 'Review the damaged or nailed-down sets before unlinking.';
  end if;

  if stock.quantity_on_hand > 0 then
    perform dp_inventory_private.transfer_set(p_set_id, -stock.quantity_on_hand);
  end if;
  update public.inventory_items set active = false, updated_at = now() where id = p_set_id;
end $$;
revoke all on function public.dp_unlink_inventory_set(uuid) from public, anon;
grant execute on function public.dp_unlink_inventory_set(uuid) to authenticated;
