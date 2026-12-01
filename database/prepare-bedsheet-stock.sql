
-- Yearbe-owned bedsheet stock.
-- Run once on the correct PostgreSQL database.
-- Both products start at ZERO.
-- Enter verified physical counts separately.
-- The yearbe_bedsheet_orders table must already exist.

BEGIN;

CREATE TABLE IF NOT EXISTS yearbe_bedsheet_stock (
  product_title TEXT PRIMARY KEY CHECK (
    product_title IN (
      'White Fitted Single Bedsheet',
      'White Fitted Double Bedsheet'
    )
  ),
  available INTEGER NOT NULL DEFAULT 0
    CHECK (available >= 0),
  reserved INTEGER NOT NULL DEFAULT 0
    CHECK (reserved >= 0),
  sold INTEGER NOT NULL DEFAULT 0
    CHECK (sold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS yearbe_bedsheet_stock_reservations (
  checkout_id UUID PRIMARY KEY
    REFERENCES yearbe_bedsheet_orders(checkout_id),
  items JSONB NOT NULL
    CHECK (jsonb_typeof(items) = 'array'),
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'committed', 'released')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_yearbe_bedsheet_stock_reservations_status
  ON yearbe_bedsheet_stock_reservations(status, created_at);

INSERT INTO yearbe_bedsheet_stock(product_title)
VALUES
  ('White Fitted Single Bedsheet'),
  ('White Fitted Double Bedsheet')
ON CONFLICT (product_title) DO NOTHING;

COMMIT;
