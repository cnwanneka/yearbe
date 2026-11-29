
-- Dedicated CJ Stripe test-payment records.
-- No Stripe payments are created by this migration.
-- Existing bedsheet orders remain untouched.

CREATE TABLE IF NOT EXISTS yearbe_cj_test_payments (

  id BIGSERIAL PRIMARY KEY,

  checkout_id UUID NOT NULL
    REFERENCES yearbe_cj_checkout_sessions(checkout_id)
    ON DELETE RESTRICT,

  checkout_revision INTEGER NOT NULL
    CHECK (checkout_revision > 0),

  subtotal_pence INTEGER NOT NULL
    CHECK (subtotal_pence > 0),

  tax_pence INTEGER NOT NULL DEFAULT 0
    CHECK (tax_pence >= 0),

  amount_pence INTEGER NOT NULL
    CHECK (
      amount_pence > 0
      AND amount_pence = subtotal_pence + tax_pence
    ),

  currency TEXT NOT NULL DEFAULT 'GBP'
    CHECK (currency = 'GBP'),

  tax_verified BOOLEAN NOT NULL DEFAULT FALSE,

  warehouse_inventory_verified BOOLEAN
    NOT NULL DEFAULT FALSE,

  stripe_payment_intent_id TEXT UNIQUE,

  idempotency_key TEXT NOT NULL UNIQUE,

  status TEXT NOT NULL DEFAULT 'prepared'
    CHECK (
      status IN (
        'prepared',
        'requires_payment_method',
        'requires_action',
        'processing',
        'succeeded',
        'failed',
        'cancelled',
        'review_required'
      )
    ),

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (checkout_id, checkout_revision)
);
