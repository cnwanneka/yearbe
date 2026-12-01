
-- Yearbe CJ public checkout PREPARATION only.
-- Execute against yearbe_live as a PostgreSQL administrator.
-- Does not create orders, payment intents or customer charges.
BEGIN;

CREATE TABLE IF NOT EXISTS yearbe_cj_public_checkout_reviews (
  checkout_id UUID PRIMARY KEY,
  access_token_hash CHAR(64) NOT NULL
    CHECK (access_token_hash ~ '^[0-9a-f]{64}$'),
  product_id INTEGER NOT NULL REFERENCES cj_products(id),
  variant_id INTEGER NOT NULL REFERENCES cj_variants(id),
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  destination CHAR(2) NOT NULL CHECK (destination ~ '^[A-Z]{2}$'),
  postcode VARCHAR(20) NOT NULL DEFAULT '',
  quoted_at TIMESTAMPTZ NOT NULL,
  quote_snapshot JSONB NOT NULL CHECK (jsonb_typeof(quote_snapshot) = 'object'),
  estimated_total_pence INTEGER NOT NULL CHECK (estimated_total_pence > 0),
  currency TEXT NOT NULL DEFAULT 'GBP' CHECK (currency = 'GBP'),
  status TEXT NOT NULL DEFAULT 'review_required'
    CHECK (status = 'review_required'),
  tax_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (tax_status = 'unverified'),
  shipping_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (shipping_status = 'unverified'),
  payment_allowed BOOLEAN NOT NULL DEFAULT FALSE CHECK (payment_allowed = FALSE),
  final_customer_payable_pence INTEGER CHECK (final_customer_payable_pence IS NULL),
  stripe_payment_intent_id TEXT CHECK (stripe_payment_intent_id IS NULL),
  cj_order_id TEXT CHECK (cj_order_id IS NULL),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_cj_public_checkout_review_expiry
  ON yearbe_cj_public_checkout_reviews(expires_at);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'yearbe_cj_checkout_writer') THEN
    CREATE ROLE yearbe_cj_checkout_writer LOGIN;
  END IF;
END $$;

GRANT CONNECT ON DATABASE yearbe_live TO yearbe_cj_checkout_writer;
GRANT USAGE ON SCHEMA public TO yearbe_cj_checkout_writer;
GRANT SELECT, INSERT ON yearbe_cj_public_checkout_reviews
  TO yearbe_cj_checkout_writer;
-- No UPDATE, DELETE or permissions on orders, stock or payments are granted.

COMMIT;
