create or replace function public.dp_create_inventory_set(
  p_name text, p_sku text, p_dimensions text, p_location text, p_msrp numeric, p_components jsonb
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  set_id uuid;
  cost numeric;
  calculated_msrp numeric;
  component_count integer;
  manufacturer uuid;
begin
  perform dp_inventory_private.require_inventory_manager();
  if nullif(btrim(p_name), '') is null
      or p_components is null or jsonb_typeof(p_components) <> 'array' then
    raise exception 'Enter a set name and component SKUs';
  end if;
  if jsonb_array_length(p_components) not between 2 and 50 then
    raise exception 'Choose 2 to 50 distinct component SKUs';
  end if;
  -- Hold component prices stable until the set and its recipe are committed.
  perform item.id from public.inventory_items item
    join jsonb_to_recordset(p_components) part(component_id uuid) on item.id = part.component_id
    order by item.id for share of item;
  select count(distinct item.id), sum(coalesce(item.msrp, 0) * part.quantity), sum(coalesce(item.unit_cost, 0) * part.quantity),
    case when count(item.manufacturer_id) = count(*) and count(distinct item.manufacturer_id) = 1
         then min(item.manufacturer_id::text)::uuid end
    into component_count, calculated_msrp, cost, manufacturer
  from jsonb_to_recordset(p_components) part(component_id uuid, quantity integer)
  join public.inventory_items item on item.id = part.component_id
  where item.active and part.quantity between 1 and 999
    and not exists (select 1 from public.inventory_set_components recipe where recipe.set_id = item.id);
  if component_count <> jsonb_array_length(p_components) then
    raise exception 'Choose distinct, active inventory SKUs and positive whole-number quantities';
  end if;

  insert into public.inventory_items (name, sku, dimensions, location, msrp, unit_cost, manufacturer_id)
    values (btrim(p_name), nullif(btrim(p_sku), ''), nullif(btrim(p_dimensions), ''),
      nullif(btrim(p_location), ''), calculated_msrp, cost, manufacturer)
    returning id into set_id;
  insert into public.inventory_set_components
    select set_id, part.component_id, part.quantity
    from jsonb_to_recordset(p_components) part(component_id uuid, quantity integer);
  return set_id;
end $$;

-- A set's price is derived even when an old client sends a manual value.
create function dp_inventory_private.derive_set_msrp()
returns trigger language plpgsql security definer set search_path = '' as $$
declare total numeric;
begin
  select sum(coalesce(component.msrp, 0) * recipe.quantity) into total
    from public.inventory_set_components recipe
    join public.inventory_items component on component.id = recipe.component_id
    where recipe.set_id = new.id;
  if total is not null then new.msrp := total; end if;
  return new;
end $$;
create trigger dp_derive_set_msrp before update of msrp on public.inventory_items
  for each row execute function dp_inventory_private.derive_set_msrp();

create function dp_inventory_private.refresh_component_sets()
returns trigger language plpgsql security definer set search_path = '' as $$
declare parent uuid;
begin
  for parent in select set_id from public.inventory_set_components
      where component_id = new.id order by set_id loop
    -- Lock the parent before reading prices shared by concurrent transactions.
    perform id from public.inventory_items where id = parent for update;
    update public.inventory_items set msrp = msrp, updated_at = now() where id = parent;
  end loop;
  return new;
end $$;
create trigger dp_refresh_component_sets after update of msrp on public.inventory_items
  for each row when (old.msrp is distinct from new.msrp)
  execute function dp_inventory_private.refresh_component_sets();

update public.inventory_items item set msrp = item.msrp, updated_at = now()
  where exists (select 1 from public.inventory_set_components where set_id = item.id);
