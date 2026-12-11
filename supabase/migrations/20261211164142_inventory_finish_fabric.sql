alter table public.inventory_items
  add column if not exists finish text,
  add column if not exists fabric text;
