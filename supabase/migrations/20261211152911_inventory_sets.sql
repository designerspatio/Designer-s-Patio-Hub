create schema if not exists dp_inventory_private;

create table public.inventory_set_components (
  set_id uuid not null references public.inventory_items(id) on delete restrict,
  component_id uuid not null references public.inventory_items(id) on delete restrict,
  quantity integer not null check (quantity between 1 and 999),
  primary key (set_id, component_id),
  check (set_id <> component_id)
);

create index inventory_set_components_component_idx on public.inventory_set_components(component_id);
alter table public.inventory_set_components enable row level security;
revoke all on public.inventory_set_components from public, anon, authenticated;
grant select on public.inventory_set_components to authenticated;
create policy staff_read_inventory_sets on public.inventory_set_components
  for select to authenticated using (exists (
    select 1 from public.profiles where id = (select auth.uid()) and active
  ));

create function dp_inventory_private.require_inventory_manager()
returns void language plpgsql set search_path = '' as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and active and id in (
    '17b37a5d-1774-46fe-ae3a-b3ce76671e02',
    '1e670fd1-6576-4d63-a8d4-d828c8a98025',
    'f6d8dcdf-1c10-4a81-a0e0-b76559864b6a'
  )) then
    raise exception 'Inventory management access required' using errcode = '42501';
  end if;
end $$;

create function public.dp_create_inventory_set(
  p_name text, p_sku text, p_dimensions text, p_location text, p_msrp numeric, p_components jsonb
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  set_id uuid;
  cost numeric;
  component_count integer;
  manufacturer uuid;
begin
  perform dp_inventory_private.require_inventory_manager();
  if nullif(btrim(p_name), '') is null or p_msrp is null or p_msrp < 0 or p_msrp > 10000000
      or p_components is null or jsonb_typeof(p_components) <> 'array' then
    raise exception 'Enter a set name, valid MSRP, and component SKUs';
  end if;
  if jsonb_array_length(p_components) not between 2 and 50 then
    raise exception 'Choose 2 to 50 distinct component SKUs';
  end if;
  select count(distinct item.id), sum(coalesce(item.unit_cost, 0) * part.quantity),
    case when count(item.manufacturer_id) = count(*) and count(distinct item.manufacturer_id) = 1
         then min(item.manufacturer_id::text)::uuid end
    into component_count, cost, manufacturer
  from jsonb_to_recordset(p_components) part(component_id uuid, quantity integer)
  join public.inventory_items item on item.id = part.component_id
  where item.active and part.quantity between 1 and 999
    and not exists (select 1 from public.inventory_set_components recipe where recipe.set_id = item.id);
  if component_count <> jsonb_array_length(p_components) then
    raise exception 'Choose distinct, active inventory SKUs and positive whole-number quantities';
  end if;

  insert into public.inventory_items (name, sku, dimensions, location, msrp, unit_cost, manufacturer_id)
    values (btrim(p_name), nullif(btrim(p_sku), ''), nullif(btrim(p_dimensions), ''),
      nullif(btrim(p_location), ''), p_msrp, cost, manufacturer)
    returning id into set_id;
  insert into public.inventory_set_components
    select set_id, part.component_id, part.quantity
    from jsonb_to_recordset(p_components) part(component_id uuid, quantity integer);
  return set_id;
end $$;

create function dp_inventory_private.transfer_set(p_set_id uuid, p_units integer)
returns void language plpgsql set search_path = '' as $$
declare
  stock public.inventory_items%rowtype;
  part record;
  reason text;
begin
  select * into stock from public.inventory_items where id = p_set_id for update;
  if not exists (select 1 from public.inventory_set_components where set_id = p_set_id) then
    raise exception 'Inventory set not found';
  end if;
  if p_units > 0 and not stock.active then raise exception 'Inventory set is inactive'; end if;
  if p_units < 0 and -p_units > stock.quantity_on_hand-stock.quantity_damaged-stock.quantity_nailed_down then
    raise exception 'Only sellable assembled sets can be broken apart';
  end if;
  reason := case when p_units > 0 then 'Assembled set ' else 'Broke apart set ' end || stock.name;
  for part in
    select item.id, item.name, item.active, item.quantity_on_hand, item.quantity_damaged,
      item.quantity_nailed_down, recipe.quantity * p_units as units
    from public.inventory_set_components recipe
    join public.inventory_items item on item.id = recipe.component_id
    where recipe.set_id = p_set_id order by item.id for update of item
  loop
    if p_units > 0 and (not part.active or part.units > part.quantity_on_hand-part.quantity_damaged-part.quantity_nailed_down)
    then raise exception 'Insufficient sellable stock for %', part.name; end if;
    update public.inventory_items set quantity_on_hand = quantity_on_hand - part.units, updated_at = now() where id = part.id;
    insert into public.inventory_movements
      (inventory_item_id, movement_type, quantity_change, quantity_before, quantity_after, reason, created_by)
      values (part.id, 'Adjustment', -part.units, part.quantity_on_hand, part.quantity_on_hand-part.units, reason, auth.uid());
  end loop;
  update public.inventory_items set quantity_on_hand = quantity_on_hand + p_units, updated_at = now() where id = p_set_id;
  insert into public.inventory_movements
    (inventory_item_id, movement_type, quantity_change, quantity_before, quantity_after, reason, created_by)
    values (p_set_id, 'Adjustment', p_units, stock.quantity_on_hand, stock.quantity_on_hand+p_units, reason, auth.uid());
end $$;

create function public.dp_transfer_inventory_set(p_set_id uuid, p_units integer)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform dp_inventory_private.require_inventory_manager();
  if p_units is null or p_units = 0 or abs(p_units::bigint) > 1000 then
    raise exception 'Enter a whole-number quantity from 1 to 1,000';
  end if;
  perform dp_inventory_private.transfer_set(p_set_id, p_units);
end $$;

-- This runs before the existing stock validation and deduction triggers.
create function dp_inventory_private.prepare_inventory_set_sale()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  available integer;
  needed integer;
begin
  if new.fulfillment_method is distinct from 'Inventory'
    or new.quantity is null or new.quantity <= 0
    or not exists (select 1 from public.inventory_set_components where set_id = new.inventory_item_id)
  then return new; end if;
  if not exists (select 1 from public.profiles where id = auth.uid() and active) then
    raise exception 'Active staff account required' using errcode = '42501';
  end if;
  select quantity_on_hand-quantity_damaged-quantity_nailed_down into available
    from public.inventory_items where id = new.inventory_item_id for update;
  if tg_op = 'UPDATE' and old.fulfillment_method = 'Inventory'
      and old.inventory_item_id = new.inventory_item_id then
    available := available + old.quantity;
  end if;
  needed := new.quantity - available;
  if needed > 0 then
    perform dp_inventory_private.transfer_set(new.inventory_item_id, needed);
  end if;
  return new;
end $$;
create trigger dp_prepare_inventory_set_sale
  before insert or update of quantity,fulfillment_method,inventory_item_id on public.sales_order_items
  for each row execute function dp_inventory_private.prepare_inventory_set_sale();

-- Validate loose component demand across the quote, including direct SKU lines.
create or replace function public.dp_validate_quote_inventory()
returns trigger language plpgsql set search_path = '' as $$
declare shortage text;
begin
  if new.inventory_item_id is null then return new; end if;
  if new.quantity is null or new.quantity <= 0 then raise exception 'Inventory quote quantity must be positive'; end if;
  perform pg_advisory_xact_lock(hashtextextended('inventory-quote:' || new.quote_id::text, 0));
  perform 1 from public.inventory_items where id = new.inventory_item_id for update;
  with requested as (
    select inventory_item_id as id, sum(quantity) as quantity
    from (
      select inventory_item_id, quantity from public.quote_items
        where quote_id = new.quote_id and inventory_item_id is not null and id <> new.id
      union all select new.inventory_item_id, new.quantity
    ) lines group by inventory_item_id
  ), loose_demand as (
    select r.id, r.quantity from requested r
      where not exists (select 1 from public.inventory_set_components where set_id = r.id)
    union all
    select recipe.component_id,
      greatest(0, r.quantity - (item.quantity_on_hand-item.quantity_damaged-item.quantity_nailed_down)) * recipe.quantity
      from requested r join public.inventory_set_components recipe on recipe.set_id = r.id
      join public.inventory_items item on item.id = r.id
  ), demand as (
    select id, sum(quantity) as quantity from loose_demand group by id having sum(quantity) > 0
  )
  select item.name into shortage from public.inventory_items item
  left join demand on demand.id = item.id
  left join requested on requested.id = item.id
  where (requested.id is not null and not item.active)
    or (demand.id is not null and
      (not item.active or demand.quantity > item.quantity_on_hand-item.quantity_damaged-item.quantity_nailed_down))
  order by item.id limit 1;
  if shortage is not null then raise exception 'Insufficient sellable inventory for %', shortage; end if;
  return new;
end $$;

create function public.dp_public_inventory_set_contents(p_item_id uuid)
returns table(component_name text, quantity integer)
language sql stable security definer set search_path = '' as $$
  select component.name, recipe.quantity
    from public.inventory_set_components recipe
    join public.inventory_items item on item.id = recipe.set_id
    join public.inventory_items component on component.id = recipe.component_id
    where recipe.set_id = p_item_id and item.active
    order by component.name, component.id
$$;

revoke all on function public.dp_create_inventory_set(text,text,text,text,numeric,jsonb),
  public.dp_transfer_inventory_set(uuid,integer), public.dp_public_inventory_set_contents(uuid) from public, anon;
grant execute on function public.dp_create_inventory_set(text,text,text,text,numeric,jsonb),
  public.dp_transfer_inventory_set(uuid,integer) to authenticated;
grant execute on function public.dp_public_inventory_set_contents(uuid) to anon, authenticated;

create function public.dp_record_inventory_set_count(p_count_id uuid, p_set_id uuid, p_found jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  status text;
  entry record;
  complete boolean := true;
  matched integer := 0;
  previous integer;
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and active) then
    raise exception 'Active staff account required' using errcode = '42501';
  end if;
  select inventory_counts.status into status from public.inventory_counts where id = p_count_id for update;
  if status is distinct from 'In Progress' then raise exception 'Count is closed or missing'; end if;
  if not exists (select 1 from public.inventory_count_lines where count_id = p_count_id and inventory_item_id = p_set_id)
      or p_found is null or jsonb_typeof(p_found) <> 'array' then
    raise exception 'Set is outside this count or the component counts are missing';
  end if;

  for entry in
    select recipe.component_id, recipe.quantity as expected, found.quantity
    from public.inventory_set_components recipe
    left join jsonb_to_recordset(p_found) found(component_id uuid, quantity integer) using (component_id)
    where recipe.set_id = p_set_id
    order by recipe.component_id
  loop
    if entry.quantity is null or entry.quantity not between 0 and entry.expected then
      raise exception 'Enter the quantity found for every component';
    end if;
    complete := complete and entry.quantity = entry.expected;
    matched := matched + 1;
  end loop;
  if matched < 2 or matched <> jsonb_array_length(p_found)
    or matched <> (select count(*) from public.inventory_set_components where set_id = p_set_id) then
    raise exception 'Component counts do not match this set';
  end if;
  if complete then
    perform public.dp_record_inventory_scan(p_count_id, p_set_id, 1);
    return true;
  end if;
  if not exists (select 1 from jsonb_to_recordset(p_found) found(component_id uuid, quantity integer) where quantity > 0)
  then raise exception 'Enter at least one piece found, or cancel this scan'; end if;

  for entry in
    select * from jsonb_to_recordset(p_found) found(component_id uuid, quantity integer)
    where quantity > 0 order by component_id
  loop
    select counted_qty into previous from public.inventory_count_lines
      where count_id = p_count_id and inventory_item_id = entry.component_id;
    if not found then raise exception 'A component is outside this count. Use an all-locations count for this incomplete set'; end if;
    perform public.dp_set_inventory_count_quantity(p_count_id, entry.component_id, previous + entry.quantity);
  end loop;
  return false;
end $$;
revoke all on function public.dp_record_inventory_set_count(uuid,uuid,jsonb) from public, anon;
grant execute on function public.dp_record_inventory_set_count(uuid,uuid,jsonb) to authenticated;
