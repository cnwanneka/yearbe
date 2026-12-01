
-- Run on the existing yearbe development database, and later on the
-- EMPTY yearbe_live database after its base orders and stock migrations.
-- Does not delete or alter the 16 historical paid sandbox orders.
BEGIN;

ALTER TABLE yearbe_bedsheet_orders
  ADD COLUMN IF NOT EXISTS abandoned_at TIMESTAMPTZ;

ALTER TABLE yearbe_bedsheet_orders
  ADD COLUMN IF NOT EXISTS confirmation_email_status TEXT;

ALTER TABLE yearbe_bedsheet_orders
  DROP CONSTRAINT IF EXISTS yearbe_bedsheet_orders_status_check;

ALTER TABLE yearbe_bedsheet_orders
  ADD CONSTRAINT yearbe_bedsheet_orders_status_check
  CHECK (status IN ('pending', 'paid', 'abandoned'));

CREATE INDEX IF NOT EXISTS idx_yearbe_bedsheet_pending_age
  ON yearbe_bedsheet_orders(created_at)
  WHERE status = 'pending';

COMMIT;
