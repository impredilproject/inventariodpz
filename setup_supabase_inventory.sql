-- DPZ INVENTARIO V2 - CONFIGURAZIONE SUPABASE COMPLETA
-- Eseguire tutto in Supabase > SQL Editor > New query > Run

create extension if not exists pgcrypto;

create table if not exists public.inventory_departments (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.inventory_categories (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.inventory_purchase_locations (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.inventory_products (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  category_id uuid references public.inventory_categories(id) on delete set null,
  purchase_location_id uuid references public.inventory_purchase_locations(id) on delete set null,
  unit text not null default 'pezzi',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.inventory_product_departments (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.inventory_products(id) on delete cascade,
  department_id uuid not null references public.inventory_departments(id) on delete cascade,
  stock numeric(12,2) not null default 0 check (stock >= 0),
  min_threshold numeric(12,2) not null default 0 check (min_threshold >= 0),
  updated_at timestamptz not null default now(),
  unique(product_id, department_id)
);

create table if not exists public.inventory_daily_counts (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.inventory_products(id) on delete cascade,
  department_id uuid not null references public.inventory_departments(id) on delete cascade,
  counted_on date not null default current_date,
  quantity numeric(12,2) not null default 0 check (quantity >= 0),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(product_id, department_id, counted_on)
);

create table if not exists public.inventory_requests (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.inventory_products(id) on delete cascade,
  department_id uuid not null references public.inventory_departments(id) on delete cascade,
  requested_qty numeric(12,2) not null check (requested_qty > 0),
  purchased_qty numeric(12,2) not null default 0 check (purchased_qty >= 0),
  due_date date not null,
  priority text not null default 'normal' check (priority in ('urgent','high','normal','planned')),
  status text not null default 'open' check (status in ('open','partial','completed','cancelled')),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.inventory_purchase_events (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.inventory_requests(id) on delete cascade,
  quantity numeric(12,2) not null check (quantity > 0),
  note text,
  created_at timestamptz not null default now()
);

create table if not exists public.inventory_stock_movements (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.inventory_products(id) on delete cascade,
  department_id uuid not null references public.inventory_departments(id) on delete cascade,
  movement_type text not null check (movement_type in ('consume','restock','count','adjust')),
  quantity_delta numeric(12,2) not null,
  stock_after numeric(12,2) not null check (stock_after >= 0),
  note text,
  created_at timestamptz not null default now()
);

create index if not exists inventory_requests_open_idx on public.inventory_requests(status, due_date, priority);
create index if not exists inventory_movements_created_idx on public.inventory_stock_movements(created_at desc);
create index if not exists inventory_product_departments_dept_idx on public.inventory_product_departments(department_id);

create or replace function public.inventory_touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists inventory_products_touch on public.inventory_products;
create trigger inventory_products_touch before update on public.inventory_products
for each row execute function public.inventory_touch_updated_at();

drop trigger if exists inventory_product_departments_touch on public.inventory_product_departments;
create trigger inventory_product_departments_touch before update on public.inventory_product_departments
for each row execute function public.inventory_touch_updated_at();

drop trigger if exists inventory_daily_counts_touch on public.inventory_daily_counts;
create trigger inventory_daily_counts_touch before update on public.inventory_daily_counts
for each row execute function public.inventory_touch_updated_at();

drop trigger if exists inventory_requests_touch on public.inventory_requests;
create trigger inventory_requests_touch before update on public.inventory_requests
for each row execute function public.inventory_touch_updated_at();

create or replace function public.inventory_change_stock(
  p_product_id uuid,
  p_department_id uuid,
  p_delta numeric,
  p_movement_type text default 'adjust',
  p_note text default null
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current numeric;
  v_new numeric;
begin
  if p_movement_type not in ('consume','restock','count','adjust') then
    raise exception 'Tipo movimento non valido';
  end if;

  select stock into v_current
  from public.inventory_product_departments
  where product_id = p_product_id and department_id = p_department_id
  for update;

  if not found then
    raise exception 'Prodotto non associato al reparto';
  end if;

  v_new := greatest(0, v_current + p_delta);

  update public.inventory_product_departments
  set stock = v_new, updated_at = now()
  where product_id = p_product_id and department_id = p_department_id;

  insert into public.inventory_stock_movements(product_id, department_id, movement_type, quantity_delta, stock_after, note)
  values (p_product_id, p_department_id, p_movement_type, v_new - v_current, v_new, p_note);

  return v_new;
end;
$$;

create or replace function public.inventory_save_daily_snapshot(
  p_department_id uuid,
  p_counted_on date default current_date
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  insert into public.inventory_daily_counts(product_id, department_id, counted_on, quantity)
  select product_id, department_id, p_counted_on, stock
  from public.inventory_product_departments
  where department_id = p_department_id
  on conflict (product_id, department_id, counted_on)
  do update set quantity = excluded.quantity, updated_at = now();

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function public.inventory_register_purchase(
  p_request_id uuid,
  p_quantity numeric,
  p_note text default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request public.inventory_requests%rowtype;
  v_remaining numeric;
  v_qty numeric;
  v_new_status text;
begin
  select * into v_request
  from public.inventory_requests
  where id = p_request_id
  for update;

  if not found then raise exception 'Richiesta non trovata'; end if;
  if v_request.status in ('completed','cancelled') then raise exception 'Richiesta già chiusa'; end if;

  v_remaining := greatest(0, v_request.requested_qty - v_request.purchased_qty);
  v_qty := least(greatest(0, p_quantity), v_remaining);
  if v_qty <= 0 then raise exception 'Quantità non valida'; end if;

  v_new_status := case when v_request.purchased_qty + v_qty >= v_request.requested_qty then 'completed' else 'partial' end;

  update public.inventory_requests
  set purchased_qty = purchased_qty + v_qty,
      status = v_new_status,
      updated_at = now()
  where id = p_request_id;

  insert into public.inventory_purchase_events(request_id, quantity, note)
  values (p_request_id, v_qty, p_note);

  perform public.inventory_change_stock(v_request.product_id, v_request.department_id, v_qty, 'restock', coalesce(p_note,'Acquisto registrato'));

  return v_new_status;
end;
$$;

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on all tables in schema public to anon, authenticated;
grant execute on function public.inventory_change_stock(uuid,uuid,numeric,text,text) to anon, authenticated;
grant execute on function public.inventory_save_daily_snapshot(uuid,date) to anon, authenticated;
grant execute on function public.inventory_register_purchase(uuid,numeric,text) to anon, authenticated;

alter table public.inventory_departments enable row level security;
alter table public.inventory_categories enable row level security;
alter table public.inventory_purchase_locations enable row level security;
alter table public.inventory_products enable row level security;
alter table public.inventory_product_departments enable row level security;
alter table public.inventory_daily_counts enable row level security;
alter table public.inventory_requests enable row level security;
alter table public.inventory_purchase_events enable row level security;
alter table public.inventory_stock_movements enable row level security;

-- Politiche aperte per la prima versione senza login.
-- La chiave anon è pubblica: prima dell'uso definitivo conviene aggiungere autenticazione e ruoli reali.
do $$
declare t text;
begin
  foreach t in array array[
    'inventory_departments','inventory_categories','inventory_purchase_locations','inventory_products',
    'inventory_product_departments','inventory_daily_counts','inventory_requests',
    'inventory_purchase_events','inventory_stock_movements'
  ] loop
    execute format('drop policy if exists %I on public.%I', t || '_anon_all', t);
    execute format('create policy %I on public.%I for all to anon, authenticated using (true) with check (true)', t || '_anon_all', t);
  end loop;
end $$;

insert into public.inventory_departments(slug,name,sort_order) values
  ('cucina','Cucina',1),('pizzeria','Pizzeria',2),('bancone','Bancone',3)
on conflict (slug) do update set name=excluded.name, sort_order=excluded.sort_order;

insert into public.inventory_categories(name,sort_order) values
  ('Pasta e riso',1),('Dispensa',2),('Frutta e verdura',3),('Carne',4),('Pesce',5),
  ('Latticini e formaggi',6),('Salumi',7),('Surgelati',8),('Bevande',9),('Birre e vini',10),
  ('Caffetteria e distillati',11),('Dolci',12),('Monouso e imballaggi',13),('Pulizia',14),('Altro',99)
on conflict (name) do update set sort_order=excluded.sort_order;

insert into public.inventory_purchase_locations(name,sort_order) values
  ('Supermercato',1),('Fruttivendolo',2),('Pescheria',3),('Macelleria',4),('Caseificio',5),
  ('Deposito bevande',6),('Grossista',7),('Fornitore surgelati',8),('Fornitore pulizia',9),('Altro',99)
on conflict (name) do update set sort_order=excluded.sort_order;


-- Prodotti iniziali e associazione ai reparti
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Paccheri', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pasta e riso' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Paccheri' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Fusilloni', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pasta e riso' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Fusilloni' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Tagliolini', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pasta e riso' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Tagliolini' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Ravioli', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pasta e riso' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Ravioli' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Riso', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pasta e riso' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Riso' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Passata di pomodoro', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Passata di pomodoro' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Passata di pomodoro' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Sugo pronto', c.id, l.id, 'barattoli' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Sugo pronto' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Sugo pronto' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Olio EVO', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Olio EVO' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Olio EVO' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Olio di semi', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Olio di semi' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Sale fino', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Sale fino' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Sale fino' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Sale grosso', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Sale grosso' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Pepe nero', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Pepe nero' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Farina', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Farina' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Pangrattato', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Pangrattato' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Uova', c.id, l.id, 'pezzi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Uova' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Prezzemolo', c.id, l.id, 'mazzi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Fruttivendolo'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Prezzemolo' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Aglio', c.id, l.id, 'teste' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Aglio' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Cipolla', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Cipolla' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Cipolla' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Limoni', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Fruttivendolo'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Limoni' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Insalata', c.id, l.id, 'cassette' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Fruttivendolo'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Insalata' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Lattuga', c.id, l.id, 'pezzi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Lattuga' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Pomodori', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Pomodori' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Patate', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Fruttivendolo'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Patate' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Cozze', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pesce' and l.name='Pescheria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Cozze' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Vongole', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pesce' and l.name='Pescheria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Vongole' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Calamari', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pesce' and l.name='Pescheria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Calamari' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Gamberi', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pesce' and l.name='Pescheria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Gamberi' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Pesce spada', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pesce' and l.name='Pescheria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Pesce spada' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Tonno', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pesce' and l.name='Pescheria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Tonno' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Tonno' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Polpo', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pesce' and l.name='Pescheria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Polpo' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Carne trita', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Carne' and l.name='Macelleria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Carne trita' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Cotoletta', c.id, l.id, 'pezzi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Carne' and l.name='Macelleria'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Cotoletta' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Frittura mista', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Surgelati' and l.name='Fornitore surgelati'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Frittura mista' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Guanti', c.id, l.id, 'scatole' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Guanti' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Pellicola', c.id, l.id, 'rotoli' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Pellicola' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Alluminio', c.id, l.id, 'rotoli' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Alluminio' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Carta forno', c.id, l.id, 'rotoli' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Carta forno' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Detersivo piatti', c.id, l.id, 'flaconi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pulizia' and l.name='Fornitore pulizia'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Detersivo piatti' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Sgrassatore', c.id, l.id, 'flaconi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Pulizia' and l.name='Fornitore pulizia'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Sgrassatore' and d.slug='cucina'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Farina pizza', c.id, l.id, 'sacchi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Farina pizza' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Lievito', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Lievito' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Fior di latte', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Latticini e formaggi' and l.name='Caseificio'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Fior di latte' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Mozzarella di bufala', c.id, l.id, 'pezzi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Latticini e formaggi' and l.name='Caseificio'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Mozzarella di bufala' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Parmigiano', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Latticini e formaggi' and l.name='Caseificio'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Parmigiano' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Grana', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Latticini e formaggi' and l.name='Caseificio'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Grana' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Gorgonzola', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Latticini e formaggi' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Gorgonzola' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Emmental', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Latticini e formaggi' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Emmental' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Prosciutto cotto', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Salumi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Prosciutto cotto' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Prosciutto crudo', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Salumi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Prosciutto crudo' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Salame piccante', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Salumi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Salame piccante' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Wurstel', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Salumi' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Wurstel' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Patatine', c.id, l.id, 'cartoni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Surgelati' and l.name='Fornitore surgelati'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Patatine' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Funghi', c.id, l.id, 'barattoli' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Funghi' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Olive nere', c.id, l.id, 'barattoli' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Olive nere' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Carciofi', c.id, l.id, 'barattoli' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Carciofi' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Nduja', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Salumi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Nduja' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Bresaola', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Salumi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Bresaola' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Rucola', c.id, l.id, 'buste' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Fruttivendolo'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Rucola' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Melanzane', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Fruttivendolo'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Melanzane' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Zucchine', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Frutta e verdura' and l.name='Fruttivendolo'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Zucchine' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Mortadella', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Salumi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Mortadella' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Pistacchio', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dispensa' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Pistacchio' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Cartoni pizza', c.id, l.id, 'pacchi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Cartoni pizza' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Box patatine', c.id, l.id, 'pacchi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Box patatine' and d.slug='pizzeria'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Acqua naturale 75 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Bevande' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Acqua naturale 75 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Acqua frizzante 75 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Bevande' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Acqua frizzante 75 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Coca-Cola vetro 33 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Bevande' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Coca-Cola vetro 33 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Coca-Cola Zero vetro 33 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Bevande' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Coca-Cola Zero vetro 33 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Fanta vetro 33 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Bevande' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Fanta vetro 33 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Sprite vetro 33 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Bevande' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Sprite vetro 33 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Nastro Azzurro 33 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Nastro Azzurro 33 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Beck''s 33 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Beck''s 33 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Ceres 33 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Ceres 33 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Leffe Rossa 33 cl', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Leffe Rossa 33 cl' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Birra piccola', c.id, l.id, 'fusti' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Birra piccola' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Birra media', c.id, l.id, 'fusti' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Birra media' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Birra analcolica', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Birra analcolica' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Birra senza glutine', c.id, l.id, 'casse' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Deposito bevande'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Birra senza glutine' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Vino bianco sfuso', c.id, l.id, 'litri' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Vino bianco sfuso' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Vino rosato sfuso', c.id, l.id, 'litri' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Vino rosato sfuso' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Vino rosso sfuso', c.id, l.id, 'litri' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Vino rosso sfuso' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Prosecco', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Birre e vini' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Prosecco' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Caffè', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Caffè' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Decaffeinato', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Decaffeinato' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Zucchero', c.id, l.id, 'kg' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Supermercato'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Zucchero' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Amari assortiti', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Amari assortiti' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Limoncello', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Limoncello' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Montenegro', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Montenegro' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Jägermeister', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Jägermeister' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Havana 7', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Havana 7' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Jack Daniel''s', c.id, l.id, 'bottiglie' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Caffetteria e distillati' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Jack Daniel''s' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Sorbetto limone', c.id, l.id, 'confezioni' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dolci' and l.name='Fornitore surgelati'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Sorbetto limone' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Cheesecake', c.id, l.id, 'pezzi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dolci' and l.name='Fornitore surgelati'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Cheesecake' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Tartufo', c.id, l.id, 'pezzi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Dolci' and l.name='Fornitore surgelati'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Tartufo' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Bicchieri', c.id, l.id, 'pacchi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Bicchieri' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Tovaglioli', c.id, l.id, 'pacchi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Tovaglioli' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;
insert into public.inventory_products(name,category_id,purchase_location_id,unit)
select 'Cannucce', c.id, l.id, 'pacchi' from public.inventory_categories c, public.inventory_purchase_locations l
where c.name='Monouso e imballaggi' and l.name='Grossista'
on conflict (name) do update set category_id=excluded.category_id,purchase_location_id=excluded.purchase_location_id,unit=excluded.unit,active=true;
insert into public.inventory_product_departments(product_id,department_id,stock,min_threshold)
select p.id,d.id,0,0 from public.inventory_products p, public.inventory_departments d
where p.name='Cannucce' and d.slug='bancone'
on conflict (product_id,department_id) do nothing;


-- Abilita Realtime senza generare errore se una tabella è già presente.
do $$
declare t text;
begin
  foreach t in array array['inventory_product_departments','inventory_requests','inventory_products'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname='supabase_realtime' and schemaname='public' and tablename=t
    ) then
      execute format('alter publication supabase_realtime add table public.%I',t);
    end if;
  end loop;
end $$;
