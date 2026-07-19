-- Sales + inventory demo domain: 90 days of data with weekly seasonality,
-- an EMEA revenue dip over the last 14 days, and two products trending toward
-- stockout. Deterministic via setseed. Re-runnable (drops and recreates).

BEGIN;

DROP TABLE IF EXISTS order_items, orders, inventory_snapshots, warehouses, products, regions CASCADE;

CREATE TABLE regions (
  id   text PRIMARY KEY,
  name text NOT NULL
);

INSERT INTO regions VALUES
  ('NA',    'North America'),
  ('EMEA',  'Europe, Middle East & Africa'),
  ('APAC',  'Asia Pacific'),
  ('LATAM', 'Latin America');

CREATE TABLE products (
  id               serial PRIMARY KEY,
  sku              text UNIQUE NOT NULL,
  name             text NOT NULL,
  category         text NOT NULL,
  unit_price_cents int  NOT NULL
);

INSERT INTO products (sku, name, category, unit_price_cents) VALUES
  ('SKU-ALPHA',  'Aurora Desk Lamp',        'Lighting',    4900),
  ('SKU-BRAVO',  'Borealis Floor Lamp',     'Lighting',   12900),
  ('SKU-CANDL',  'Candela Smart Bulb 4pk',  'Lighting',    3900),
  ('SKU-DELTA',  'Delta Standing Desk',     'Furniture',  54900),
  ('SKU-ECHO',   'Echo Ergonomic Chair',    'Furniture',  32900),
  ('SKU-FOXTR',  'Foxtrot Bookshelf',       'Furniture',  18900),
  ('SKU-GOLF',   'Golf Side Table',         'Furniture',   8900),
  ('SKU-HOTEL',  'Hotel Lounge Sofa',       'Furniture',  89900),
  ('SKU-INDIA',  'India Mechanical Keyboard','Electronics', 14900),
  ('SKU-JULIE',  'Juliet 4K Monitor',       'Electronics', 39900),
  ('SKU-KILO',   'Kilo Wireless Mouse',     'Electronics',  4900),
  ('SKU-LIMA',   'Lima USB-C Dock',         'Electronics', 19900),
  ('SKU-MIKE',   'Mike Noise-Cancel Headset','Electronics', 24900),
  ('SKU-NOVMB',  'November Webcam Pro',     'Electronics', 12900),
  ('SKU-OSCAR',  'Oscar Ceramic Mug Set',   'Kitchen',     2900),
  ('SKU-PAPA',   'Papa French Press',       'Kitchen',     4900),
  ('SKU-QUEBC',  'Quebec Chef Knife',       'Kitchen',     9900),
  ('SKU-ROMEO',  'Romeo Cast-Iron Pan',     'Kitchen',     7900),
  ('SKU-SIERA',  'Sierra Espresso Grinder', 'Kitchen',    22900),
  ('SKU-TANGO',  'Tango Yoga Mat',          'Wellness',    3900),
  ('SKU-UNIFM',  'Uniform Resistance Bands','Wellness',    2500),
  ('SKU-VICTR',  'Victor Massage Gun',      'Wellness',   16900),
  ('SKU-WHISK',  'Whiskey Air Purifier',    'Wellness',   27900),
  ('SKU-XRAY',   'Xray Fitness Tracker',    'Wellness',   11900);

CREATE TABLE warehouses (
  id        serial PRIMARY KEY,
  region_id text NOT NULL REFERENCES regions(id),
  name      text NOT NULL
);

INSERT INTO warehouses (region_id, name) VALUES
  ('NA',    'Reno DC'),
  ('NA',    'Columbus DC'),
  ('EMEA',  'Rotterdam DC'),
  ('EMEA',  'Katowice DC'),
  ('APAC',  'Singapore DC'),
  ('LATAM', 'Guadalajara DC');

CREATE TABLE orders (
  id         bigserial PRIMARY KEY,
  region_id  text NOT NULL REFERENCES regions(id),
  ordered_at timestamptz NOT NULL,
  status     text NOT NULL DEFAULT 'completed'
);

CREATE TABLE order_items (
  order_id         bigint NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id       int NOT NULL REFERENCES products(id),
  qty              int NOT NULL,
  unit_price_cents int NOT NULL
);

SELECT setseed(0.42);

-- Orders: per day x region, base volume scaled by weekend dip, weekly
-- sinusoid, noise, and a 45% EMEA slump over the last 14 days.
INSERT INTO orders (region_id, ordered_at, status)
SELECT
  r.id,
  d + (random() * interval '24 hours'),
  CASE WHEN random() < 0.04 THEN 'refunded' ELSE 'completed' END
FROM generate_series(
       now()::date - interval '89 days',
       now()::date,
       interval '1 day') AS d
CROSS JOIN regions r
CROSS JOIN LATERAL generate_series(1, greatest(1, round(
    (CASE r.id WHEN 'NA' THEN 60 WHEN 'EMEA' THEN 45 WHEN 'APAC' THEN 35 ELSE 20 END)
  * (CASE WHEN extract(dow FROM d) IN (0, 6) THEN 0.62 ELSE 1.0 END)
  * (1 + 0.15 * sin(extract(epoch FROM d) / 86400.0 / 7.0 * 2 * pi()))
  * (CASE WHEN r.id = 'EMEA' AND d > now()::date - interval '14 days' THEN 0.55 ELSE 1.0 END)
  * (0.85 + random() * 0.3)
)::int)) AS g;

-- 1-3 line items per order; product mix skewed by region hash for variety.
INSERT INTO order_items (order_id, product_id, qty, unit_price_cents)
SELECT o.id, p.id, 1 + floor(random() * 4)::int, p.unit_price_cents
FROM orders o
CROSS JOIN LATERAL (
  SELECT id, unit_price_cents
  FROM products
  WHERE o.id IS NOT NULL
  ORDER BY random()
  LIMIT 1 + (o.id % 3)
) p;

CREATE INDEX ON orders (ordered_at);
CREATE INDEX ON orders (region_id, ordered_at);
CREATE INDEX ON order_items (order_id);

CREATE TABLE inventory_snapshots (
  warehouse_id  int NOT NULL REFERENCES warehouses(id),
  product_id    int NOT NULL REFERENCES products(id),
  taken_at      timestamptz NOT NULL,
  qty           int NOT NULL,
  reorder_point int NOT NULL,
  PRIMARY KEY (warehouse_id, product_id, taken_at)
);

-- Daily snapshots. Most products hover well above reorder point;
-- SKU-ALPHA and SKU-JULIE decline steadily toward stockout in recent weeks.
INSERT INTO inventory_snapshots (warehouse_id, product_id, taken_at, qty, reorder_point)
SELECT
  w.id,
  p.id,
  d,
  greatest(0, round(
    CASE
      WHEN p.sku IN ('SKU-ALPHA', 'SKU-JULIE') THEN
        620 - 6.3 * (89 - (now()::date - d::date)) + (random() * 40 - 20)
      ELSE
        300 + 400 * random_base.r + 60 * sin(extract(epoch FROM d) / 86400.0 / 11.0) + (random() * 50 - 25)
    END
  )::int),
  CASE WHEN p.sku IN ('SKU-ALPHA', 'SKU-JULIE') THEN 120 ELSE 100 END
FROM warehouses w
CROSS JOIN products p
CROSS JOIN LATERAL (SELECT random() AS r) random_base
CROSS JOIN generate_series(
       now()::date - interval '89 days',
       now()::date,
       interval '1 day') AS d;

CREATE INDEX ON inventory_snapshots (taken_at);
CREATE INDEX ON inventory_snapshots (product_id, taken_at);

COMMIT;

ANALYZE regions, products, warehouses, orders, order_items, inventory_snapshots;
