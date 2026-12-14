alter table public.vendor_invoices add column payment_terms text;
create table public.vendor_credits(
 id uuid primary key default gen_random_uuid(), manufacturer_id uuid not null references public.manufacturers,
 reference text not null check(length(btrim(reference))>0), amount numeric(12,2) not null check(amount>0 and amount<'Infinity'),
 credit_date date not null default current_date, notes text, created_by uuid default auth.uid() references public.profiles, created_at timestamptz default now()
);
create unique index vendor_credit_reference on public.vendor_credits(manufacturer_id,lower(btrim(reference)));
create table public.ap_reminder_settings(
 user_id uuid primary key references public.profiles on delete cascade,
 lead_days integer not null default 7 check(lead_days between 0 and 90), enabled boolean not null default true
);
alter table public.vendor_credits enable row level security;
alter table public.ap_reminder_settings enable row level security;
revoke all on public.vendor_credits,public.ap_reminder_settings from public,anon,authenticated;
grant select,insert,delete on public.vendor_credits to authenticated;
grant select,insert,update on public.ap_reminder_settings to authenticated;
create policy ap_staff on public.vendor_credits for all to authenticated using (exists(select from public.profiles where id=auth.uid() and active));
create policy own_reminders on public.ap_reminder_settings for all to authenticated using(user_id=auth.uid()) with check(user_id=auth.uid());
alter table public.vendor_payments
 add column vendor_credit_id uuid references public.vendor_credits(id),
 add column discount_percent numeric(6,3) not null default 0 check(discount_percent>=0 and discount_percent<100),
 add column discount_base numeric(12,2),
 add column discount_for uuid unique references public.vendor_payments(id) on delete cascade,
 add constraint vendor_credit_kind check ((vendor_credit_id is not null)=(coalesce(payment_method,'')='Vendor Credit')),
 add constraint vendor_discount_kind check ((discount_for is not null)=(coalesce(payment_method,'')='Payment Discount')),
 add constraint vendor_discount_base check ((discount_percent=0 and discount_base is null) or
 (discount_percent>0 and discount_base is not null and discount_base>amount and amount=discount_base-round(discount_base*discount_percent/100,2) and coalesce(payment_method,'') not in ('Vendor Credit','Payment Discount','Account Credit')));
create index ap_credit_usage on public.vendor_payments(vendor_credit_id) where vendor_credit_id is not null;
create function public.dp_check_ap_entry() returns trigger language plpgsql set search_path=public,pg_temp as $$
declare c vendor_credits%rowtype; used numeric; maker uuid;
begin
 if tg_op<>'INSERT' then
  if old.discount_for is not null and (tg_op='UPDATE' or exists(select from vendor_payments where id=old.discount_for)) then raise exception 'Remove the original payment to reverse its discount.'; end if;
  if tg_op='DELETE' then
   if old.qbo_bill_payment_id is not null then raise exception 'Reconcile this QuickBooks payment with Accounting before removing it.'; end if;
   return old;
  end if;
  if old.vendor_credit_id is not null or old.discount_for is not null or new.vendor_credit_id is not null or new.discount_for is not null or
   ((old.discount_percent>0 or new.discount_percent>0 or old.qbo_bill_payment_id is not null) and
   (old.vendor_invoice_id,old.payment_date,old.amount,old.discount_percent,old.discount_base,old.payment_method) is distinct from
   (new.vendor_invoice_id,new.payment_date,new.amount,new.discount_percent,new.discount_base,new.payment_method)) then
   raise exception 'Cannot edit a linked payment. Reverse and re-enter if unsynced.'; end if;
 end if;
 if new.discount_for is not null and pg_trigger_depth()<2 then raise exception 'Discounts must be attached to payments.'; end if;
 if new.vendor_credit_id is not null then
  select manufacturer_id into maker from vendor_invoices where id=new.vendor_invoice_id for update;
  select * into c from vendor_credits where id=new.vendor_credit_id for update;
  if not found or maker is distinct from c.manufacturer_id then raise exception 'Choose a credit from this vendor.'; end if;
  select coalesce(sum(amount),0) into used from vendor_payments where vendor_credit_id=c.id;
  if used+new.amount>c.amount then raise exception 'Insufficient vendor credit. Refresh and check the balance.'; end if;
  new.reference=c.reference;
 end if;
 return new;
end $$;
create trigger dp_check_ap_entry before insert or update or delete on public.vendor_payments for each row execute function public.dp_check_ap_entry();
create function public.dp_add_ap_discount() returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
 insert into vendor_payments(vendor_invoice_id,payment_date,amount,payment_method,discount_for,reference,notes,created_by)
 values(new.vendor_invoice_id,new.payment_date,new.discount_base-new.amount,'Payment Discount',new.id,new.reference,
 trim_scale(new.discount_percent)::text||'% of $'||new.discount_base::text,new.created_by);
 return new;
end $$;
create trigger dp_add_ap_discount after insert on public.vendor_payments for each row when (new.discount_percent>0) execute function public.dp_add_ap_discount();
create function public.dp_protect_ap_bill() returns trigger language plpgsql set search_path=public,pg_temp as $$
declare applied numeric;
begin
 select coalesce(sum(amount),0) into applied from vendor_payments where vendor_invoice_id=old.id;
 if applied>0 and (tg_op='DELETE' or new.manufacturer_id is distinct from old.manufacturer_id or new.status='Void' or new.total_amount<applied) then
  raise exception 'Reverse payments and credits before deleting, voiding, changing vendors or reducing the bill below the amount applied.'; end if;
 if tg_op='DELETE' then return old; end if;
 return new;
end $$;
create trigger dp_protect_ap_bill before update of manufacturer_id,status,total_amount or delete on public.vendor_invoices for each row execute function public.dp_protect_ap_bill();