
-- CJ fulfilment PLANS only. No supplier orders or customer payments.
-- Apply to the EXISTING yearbe_live DB; do not reset any tables.
BEGIN;

CREATE TABLE IF NOT EXISTS yearbe_cj_fulfilment_plans (
  checkout_id UUID PRIMARY KEY
    REFERENCES yearbe_cj_public_checkout_reviews(checkout_id),
  order_number VARCHAR(50) NOT NULL UNIQUE,
  product_id INTEGER NOT NULL REFERENCES cj_products(id),
  variant_id INTEGER NOT NULL REFERENCES cj_variants(id),
  cj_product_id VARCHAR(100) NOT NULL,
  cj_variant_id VARCHAR(100) NOT NULL,
  supplier_sku VARCHAR(150) NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  destination CHAR(2) NOT NULL CHECK (destination ~ '^[A-Z]{2}$'),
  shipping_method VARCHAR(100) NOT NULL,
  origin CHAR(2) NOT NULL DEFAULT 'CN' CHECK (origin = 'CN'),
  estimated_total_pence INTEGER NOT NULL CHECK (estimated_total_pence > 0),
  currency CHAR(3) NOT NULL DEFAULT 'GBP' CHECK (currency = 'GBP'),
  draft_payload JSONB NOT NULL CHECK (jsonb_typeof(draft_payload) = 'object'),
  status TEXT NOT NULL DEFAULT 'blocked_pending_compliance'
    CHECK (status = 'blocked_pending_compliance'),
  payment_verified BOOLEAN NOT NULL DEFAULT FALSE CHECK (payment_verified = FALSE),
  dispatch_allowed BOOLEAN NOT NULL DEFAULT FALSE CHECK (dispatch_allowed = FALSE),
  supplier_order_created BOOLEAN NOT NULL DEFAULT FALSE CHECK (supplier_order_created = FALSE),
  cj_order_id TEXT CHECK (cj_order_id IS NULL),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checkout_expires_at TIMESTAMPTZ NOT NULL,
  CHECK (checkout_expires_at > created_at)
);

-- The existing checkout writer can only INSERT and SELECT these plans.
-- No UPDATE, DELETE, stock or payment permissions are granted.
GRANT SELECT, INSERT ON yearbe_cj_fulfilment_plans
  TO yearbe_cj_checkout_writer;

COMMIT;
