
-- Local Stripe TEST -> CJ SANDBOX audit only.
-- No live order or payment permissions.
-- Apply to yearbe_live.

BEGIN;

CREATE TABLE IF NOT EXISTS yearbe_cj_sandbox_runs (
  checkout_id UUID PRIMARY KEY
    REFERENCES yearbe_cj_public_checkout_reviews(checkout_id),

  order_number VARCHAR(50) NOT NULL UNIQUE,

  amount_pence INTEGER NOT NULL
    CHECK (amount_pence > 0),

  stripe_payment_intent_id TEXT UNIQUE,
  stripe_verified_at TIMESTAMPTZ,

  cj_sandbox_order_id TEXT UNIQUE,

  status TEXT NOT NULL CHECK (
    status IN (
      'stripe_in_flight',
      'stripe_confirmed',
      'cj_in_flight',
      'sandbox_created',
      'requires_reconciliation'
    )
  ),

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CHECK (
    (
      stripe_verified_at IS NULL
      AND stripe_payment_intent_id IS NULL
    )
    OR
    (
      stripe_verified_at IS NOT NULL
      AND stripe_payment_intent_id IS NOT NULL
    )
  ),

  CHECK (
    cj_sandbox_order_id IS NULL
    OR status = 'sandbox_created'
  )
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'yearbe_cj_sandbox_worker'
  ) THEN
    CREATE ROLE yearbe_cj_sandbox_worker LOGIN;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE yearbe_live
TO yearbe_cj_sandbox_worker;

GRANT USAGE ON SCHEMA public
TO yearbe_cj_sandbox_worker;

GRANT SELECT ON
  yearbe_cj_public_checkout_reviews,
  yearbe_cj_fulfilment_plans,
  yearbe_cj_delivery_addresses
TO yearbe_cj_sandbox_worker;

GRANT SELECT, INSERT, UPDATE
ON yearbe_cj_sandbox_runs
TO yearbe_cj_sandbox_worker;

COMMIT;
