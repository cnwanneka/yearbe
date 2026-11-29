
-- Yearbe: permanent, append-only supplier-evidence library.
-- This table never approves customs, VAT, warehouse inventory or payments.
-- Apply to the existing yearbe database, once (safe to rerun).
CREATE TABLE IF NOT EXISTS yearbe_cj_product_evidence (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN
    ('variant', 'product', 'shipping_service')),
  product_id INTEGER,
  variant_id INTEGER,
  shipping_method TEXT,
  destination_country CHAR(2) NOT NULL
    CHECK (destination_country ~ '^[A-Z]{2}$'),
  evidence_type TEXT NOT NULL CHECK (evidence_type IN (
    'goods_value_breakdown', 'consignment_grouping',
    'dispatch_country', 'warehouse_allocation',
    'customs_origin', 'hs_code', 'importer_of_record',
    'delivery_terms', 'border_charges_payer', 'carrier_fees'
  )),
  evidence_value TEXT NOT NULL
    CHECK (char_length(evidence_value) BETWEEN 1 AND 400),
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'cj_supplier_message', 'cj_product_listing',
    'carrier_document', 'customs_broker_document', 'operator_note'
  )),
  source_reference TEXT NOT NULL
    CHECK (char_length(source_reference) BETWEEN 1 AND 300),
  source_date DATE,
  note TEXT NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
  verification_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (verification_status = 'unverified'),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT yearbe_cj_evidence_scope_shape CHECK (
    (scope_type = 'variant' AND product_id IS NOT NULL
      AND variant_id IS NOT NULL AND shipping_method IS NULL)
    OR
    (scope_type = 'product' AND product_id IS NOT NULL
      AND variant_id IS NULL AND shipping_method IS NULL)
    OR
    (scope_type = 'shipping_service' AND product_id IS NULL
      AND variant_id IS NULL AND shipping_method IS NOT NULL
      AND char_length(shipping_method) BETWEEN 1 AND 100)
  )
);

CREATE INDEX IF NOT EXISTS yearbe_cj_product_evidence_variant_idx
  ON yearbe_cj_product_evidence (destination_country, variant_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS yearbe_cj_product_evidence_product_idx
  ON yearbe_cj_product_evidence (destination_country, product_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS yearbe_cj_product_evidence_shipping_idx
  ON yearbe_cj_product_evidence (destination_country, shipping_method, recorded_at DESC);
