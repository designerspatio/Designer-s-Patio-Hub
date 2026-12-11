-- The stock ledger moves quantities between loose pieces and assembled units.
-- Both sides of that transfer must use the same component unit costs.
create function dp_inventory_private.derive_set_cost()
returns trigger language plpgsql security definer set search_path = '' as $$
declare total numeric;
begin
  select sum(coalesce(part.unit_cost, 0) * recipe.quantity) into total
    from public.inventory_set_components recipe
    join public.inventory_items part on part.id = recipe.component_id
    where recipe.set_id = new.id;
  if total is not null then new.unit_cost := total; end if;
  return new;
end $$;

create trigger dp_derive_set_cost before update of unit_cost on public.inventory_items
  for each row execute function dp_inventory_private.derive_set_cost();

create function dp_inventory_private.refresh_set_costs()
returns trigger language plpgsql security definer set search_path = '' as $$
declare parent_id uuid;
begin
  for parent_id in select set_id from public.inventory_set_components
      where component_id = new.id order by set_id loop
    perform id from public.inventory_items where id = parent_id for update;
    update public.inventory_items set unit_cost = unit_cost, updated_at = now() where id = parent_id;
  end loop;
  return new;
end $$;

create trigger dp_refresh_set_costs after update of unit_cost on public.inventory_items
  for each row when (old.unit_cost is distinct from new.unit_cost)
  execute function dp_inventory_private.refresh_set_costs();

update public.inventory_items item set unit_cost = totals.cost, updated_at = now()
  from (select recipe.set_id, sum(coalesce(part.unit_cost, 0) * recipe.quantity) as cost
        from public.inventory_set_components recipe
        join public.inventory_items part on part.id = recipe.component_id
        group by recipe.set_id) totals
  where item.id = totals.set_id and item.unit_cost is distinct from totals.cost;
