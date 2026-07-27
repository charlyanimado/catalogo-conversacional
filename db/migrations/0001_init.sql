-- Catálogo conversacional · esquema inicial
-- Postgres 14+. Idempotente: se puede correr sobre una DB ya migrada.

create extension if not exists unaccent;
create extension if not exists pg_trgm;

-- unaccent() no es IMMUTABLE (depende del diccionario), así que no se puede
-- indexar directo. Este wrapper fija el diccionario y sí es indexable.
create or replace function fold(txt text) returns text
  language sql immutable strict parallel safe
  as $$ select lower(unaccent('unaccent', txt)) $$;


-- ---------------------------------------------------------------------------
-- El conocimiento del rubro es DATO, no código.
-- tiers  = niveles de precio del negocio, con sus alias en la jerga local
-- rules  = reglas en lenguaje natural que se inyectan al prompt del agente
-- ---------------------------------------------------------------------------
create table if not exists businesses (
  id          bigserial primary key,
  slug        text unique not null,
  name        text not null,
  currency    text not null default 'BOB',
  locale      text not null default 'es-BO',
  tiers       jsonb not null default '[{"code":"retail","label":"Precio"}]'::jsonb,
  rules       jsonb not null default '[]'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);


create table if not exists products (
  id          bigserial primary key,
  business_id bigint not null references businesses(id) on delete cascade,
  sku         text not null,
  name        text not null,
  category    text not null default 'general',
  unit        text not null default 'kg',
  active      boolean not null default true,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (business_id, sku)
);

create index if not exists products_business_idx
  on products (business_id, active, sort_order);

-- Búsqueda difusa e insensible a acentos: "higado" encuentra "Hígado".
create index if not exists products_name_trgm_idx
  on products using gin (fold(name) gin_trgm_ops);


-- ---------------------------------------------------------------------------
-- Precios con vigencia. Nunca se hace UPDATE sobre un precio: se cierra el
-- vigente (valid_to = now()) y se inserta el nuevo. El historial sale gratis.
-- ---------------------------------------------------------------------------
create table if not exists prices (
  id          bigserial primary key,
  product_id  bigint not null references products(id) on delete cascade,
  tier        text not null default 'retail',
  amount      numeric(12,2) not null check (amount >= 0),
  valid_from  timestamptz not null default now(),
  valid_to    timestamptz,
  actor       text not null default 'seed'
);

-- Un único precio vigente por (producto, tier).
create unique index if not exists prices_current_uq
  on prices (product_id, tier) where valid_to is null;

create index if not exists prices_history_idx
  on prices (product_id, tier, valid_from desc);


-- ---------------------------------------------------------------------------
-- Descuento por volumen. La lista real dice "a partir de 10 kg menos 1 Bs":
-- el umbral es dato, no una constante en el código.
-- ---------------------------------------------------------------------------
create table if not exists volume_discounts (
  product_id       bigint primary key references products(id) on delete cascade,
  min_qty          numeric(10,2) not null,
  discount_amount  numeric(12,2) not null check (discount_amount >= 0),
  updated_at       timestamptz not null default now()
);


-- ---------------------------------------------------------------------------
-- Cambios propuestos por el agente, esperando confirmación humana.
-- El callback_data de Telegram es chico: el botón referencia este id.
-- ---------------------------------------------------------------------------
create table if not exists pending_changes (
  id          uuid primary key default gen_random_uuid(),
  business_id bigint not null references businesses(id) on delete cascade,
  source      text not null default 'telegram',
  actor       text not null,
  intent      text not null,
  diff_json   jsonb not null,
  status      text not null default 'pending'
                check (status in ('pending','applied','cancelled','expired')),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '15 minutes'
);

create index if not exists pending_open_idx
  on pending_changes (business_id, status, created_at desc);


create table if not exists audit_log (
  id          bigserial primary key,
  business_id bigint not null references businesses(id) on delete cascade,
  product_id  bigint references products(id) on delete set null,
  field       text not null,
  old_value   text,
  new_value   text,
  actor       text not null,
  source      text not null default 'telegram',
  at          timestamptz not null default now()
);

create index if not exists audit_product_idx on audit_log (product_id, at desc);


-- Quién puede escribir. Sin fila acá, el bot ignora el mensaje en silencio.
create table if not exists authorized_users (
  telegram_user_id  bigint primary key,
  business_id       bigint not null references businesses(id) on delete cascade,
  label             text not null,
  role              text not null default 'editor' check (role in ('editor','viewer')),
  created_at        timestamptz not null default now()
);
