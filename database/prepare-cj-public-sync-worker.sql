-- Run ONLY against yearbe_live as PostgreSQL administrator.
-- Creates a dedicated public CJ catalogue synchronisation account.
-- No order, payment, customer, fulfilment or checkout privileges.
BEGIN;

DO $$
BEGIN
  IF current_database() <> 'yearbe_live' THEN
    RAISE EXCEPTION 'Refusing to configure CJ sync role outside yearbe_live';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'yearbe_cj_sync_worker') THEN
    CREATE ROLE yearbe_cj_sync_worker LOGIN;
  END IF;
END $$;

GRANT CONNECT ON DATABASE yearbe_live TO yearbe_cj_sync_worker;
GRANT USAGE ON SCHEMA public TO yearbe_cj_sync_worker;
GRANT SELECT (id, cj_product_id, name, status)
  ON cj_products TO yearbe_cj_sync_worker;
GRANT SELECT (id, product_id, cj_variant_id, sku)
  ON cj_variants TO yearbe_cj_sync_worker;

-- Column-restricted updates only. The worker does not add/delete catalogue
-- records, change status to published or reserve/approve stock for checkout.
GRANT UPDATE (
  availability_state,
  availability_checked_at,
  variants_synced_at,
  inventory_synced_at,
  availability_not_found_count,
  availability_error_code
) ON cj_products TO yearbe_cj_sync_worker;

GRANT UPDATE (
  sku,
  variant_key,
  supplier_price_usd,
  variant_image_url,
  variant_availability_state,
  variant_availability_checked_at,
  variant_last_seen_at,
  cj_stock_quantity,
  factory_stock_quantity,
  reported_stock_quantity,
  warehouse_inventory,
  stock_checked_at,
  cost_gbp,
  usd_to_gbp_rate,
  cost_gbp_updated_at
) ON cj_variants TO yearbe_cj_sync_worker;

COMMIT;

-- In an interactive psql session, set a UNIQUE password via:
-- \password yearbe_cj_sync_worker
-- Then store it privately as CJ_SYNC_DB_PASSWORD in your local .env.
-- Never reuse CJ_PUBLIC_DB_PASSWORD, DB_PASSWORD, or a Stripe secret.
