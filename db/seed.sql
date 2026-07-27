-- Seed de demo: polleria de Cochabamba.
-- Los precios son los de la lista ANTERIOR (25/JUL) a propósito: así, cuando en
-- la demo se pega la lista del 26/JUL, el parser produce un diff real.

truncate businesses restart identity cascade;

insert into businesses (slug, name, currency, locale, tiers, rules) values (
  'polleria-central',
  'Polleria Central',
  'BOB',
  'es-BO',
  '[
    {"code":"cm",  "label":"c/m",  "aliases":["con menudo","Menor","X Menor"]},
    {"code":"sm",  "label":"s/m",  "aliases":["sin menudo"]},
    {"code":"esp", "label":"Esp.", "aliases":["Especial","Esp","Pedidos"]}
  ]'::jsonb,
  '[
    "\"X Menor\" es el producto Pollo; \"X mayor X caja\" es Pollo caja cerrada.",
    "s/m suele ser c/m + 1 y Esp c/m + 2, pero NO los derives: si la lista trae los tres, usá los de la lista y avisá cuando no cumplan la regla.",
    "\"Precio fijo\" junto a un producto significa que no lleva descuento por volumen.",
    "La nota final de trozado por mayor define quiénes SÍ tienen descuento; los productos que hoy lo tienen y no aparecen en la nota, se apagan.",
    "Los menudos (patas, molleja, hígado, hueso, corazón, cuello, cuero) nunca llevan descuento por volumen.",
    "El precio de Menudo es parejo, no tiene niveles."
  ]'::jsonb
);


-- --- Productos ------------------------------------------------------------
with b as (select id from businesses where slug = 'polleria-central')
insert into products (business_id, sku, name, category, unit, active, sort_order)
select b.id, v.sku, v.name, v.category, v.unit, v.active, v.ord
from b, (values
  ('pollo',                'Pollo',                'pollo entero', 'kg', true,  10),
  ('pollo-caja-cerrada',   'Pollo caja cerrada',   'pollo entero', 'kg', true,  20),
  ('filete',               'Filete',               'trozado',      'kg', true,  30),
  ('molida',               'Molida',               'trozado',      'kg', true,  40),
  ('pechuga',              'Pechuga',              'trozado',      'kg', true,  50),
  ('pierna-entrepierna',   'Pierna entrepierna',   'trozado',      'kg', true,  60),
  ('pierna',               'Pierna',               'trozado',      'kg', true,  70),
  ('muslo-de-pierna',      'Muslo de pierna',      'trozado',      'kg', true,  80),
  ('ala-1ra',              'Ala 1ra',              'trozado',      'kg', true,  90),
  ('muslo-de-alas',        'Muslo de alas',        'trozado',      'kg', true, 100),
  ('pistolitas',           'Pistolitas',           'trozado',      'kg', true, 110),
  ('rabadilla',            'Rabadilla',            'trozado',      'kg', true, 120),
  ('quilla',               'Quilla',               'trozado',      'kg', true, 130),
  ('ala-2da',              'Ala 2da',              'trozado',      'kg', true, 140),
  ('ala-2da-sin-escoger',  'Ala 2da sin escoger',  'trozado',      'kg', true, 150),
  ('menudo',               'Menudo',               'menudos',      'kg', true, 160),
  ('patas',                'Patas',                'menudos',      'kg', true, 170),
  ('molleja',              'Molleja',              'menudos',      'kg', true, 180),
  ('higado-con-corazon',   'Hígado con corazon',   'menudos',      'kg', true, 190),
  ('higado',               'Higado',               'menudos',      'kg', true, 200),
  ('corazon',              'Corazon',              'menudos',      'kg', true, 210),
  ('hueso',                'Hueso',                'menudos',      'kg', true, 220),
  ('cuello',               'Cuello',               'menudos',      'kg', true, 230),
  ('cuero',                'Cuero',                'menudos',      'kg', true, 240),
  ('descarte',             'Descarte',             'menudos',      'kg', true, 250),
  ('pollo-oferta',         'Pollo oferta',         'ofertas',      'kg', false, 260)
) as v(sku, name, category, unit, active, ord);


-- --- Precios vigentes (lista del 25/JUL) ----------------------------------
insert into prices (product_id, tier, amount, valid_from, actor)
select p.id, v.tier, v.amount, now() - interval '1 day', 'seed'
from products p
join (values
  ('pollo',               'cm',     20.50),
  ('pollo',               'sm',     21.50),
  ('pollo',               'esp',    22.50),
  ('pollo-caja-cerrada',  'cm',     20.00),
  ('pollo-caja-cerrada',  'sm',     21.00),
  ('pollo-caja-cerrada',  'esp',    22.50),
  ('filete',              'retail', 30.00),
  ('molida',              'retail', 34.00),
  ('pechuga',             'retail', 24.00),
  ('pierna-entrepierna',  'retail', 29.00),
  ('pierna',              'retail', 27.00),
  ('muslo-de-pierna',     'retail', 30.00),
  ('ala-1ra',             'retail', 28.00),
  ('muslo-de-alas',       'retail', 25.00),
  ('pistolitas',          'retail', 12.00),
  ('rabadilla',           'retail',  9.00),
  ('quilla',              'retail', 17.00),
  ('ala-2da',             'retail', 22.00),
  ('ala-2da-sin-escoger', 'retail', 19.00),
  ('menudo',              'retail',  9.50),
  ('patas',               'retail',  9.00),
  ('molleja',             'retail', 17.00),
  ('higado-con-corazon',  'retail', 13.00),
  ('higado',              'retail', 12.00),
  ('corazon',             'retail', 14.00),
  ('hueso',               'retail', 10.00),
  ('cuello',              'retail',  7.00),
  ('cuero',               'retail',  6.00),
  ('descarte',            'retail',  8.50),
  ('pollo-oferta',        'retail', 18.00)
) as v(sku, tier, amount) on v.sku = p.sku;


-- --- Historial previo (para que /historial tenga algo que mostrar) ---------
insert into prices (product_id, tier, amount, valid_from, valid_to, actor)
select p.id, 'retail', v.amount, now() - v.desde, now() - v.hasta, 'seed'
from products p
join (values
  ('pechuga', 22.50, interval '12 days', interval '7 days'),
  ('pechuga', 23.00, interval  '7 days', interval '1 day'),
  ('filete',  29.00, interval '10 days', interval '1 day'),
  ('ala-1ra', 26.50, interval  '9 days', interval '1 day')
) as v(sku, amount, desde, hasta) on v.sku = p.sku;


-- --- Descuento por volumen vigente ----------------------------------------
-- "Trozado x mayor a partir de 10 kg menos 1 Bs".
-- Molida está acá pero NO en la nota de la lista del 26/JUL: la importación
-- tiene que proponer apagarlo. Es el caso del Anexo B.4.
insert into volume_discounts (product_id, min_qty, discount_amount)
select p.id, 10, 1.00
from products p
where p.sku in ('filete', 'molida', 'pechuga', 'pierna', 'ala-1ra',
                'muslo-de-alas', 'rabadilla');
