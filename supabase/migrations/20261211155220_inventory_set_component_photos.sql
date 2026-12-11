create function public.dp_public_inventory_set_pieces(p_item_id uuid)
returns table(component_name text, quantity integer, image_url text, dimensions text)
language sql stable security definer set search_path = '' as $$
  select component.name, recipe.quantity, component.image_url, component.dimensions
  from public.inventory_set_components recipe
  join public.inventory_items parent on parent.id = recipe.set_id
  join public.inventory_items component on component.id = recipe.component_id
  where parent.id = p_item_id and parent.active
  order by component.name, component.id
$$;
revoke all on function public.dp_public_inventory_set_pieces(uuid) from public;
grant execute on function public.dp_public_inventory_set_pieces(uuid) to anon, authenticated;
