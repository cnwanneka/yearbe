
-- Yearbe development-only CJ import/shipping evidence ledger.
-- Run once in the EXISTING yearbe database.
-- Entries are append-only through the API and always unverified.

CREATE TABLE IF NOT EXISTS yearbe_cj_import_evidence (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  checkout_id TEXT NOT NULL,

  checkout_revision INTEGER NOT NULL
    CHECK (checkout_revision >= 1),

  variant_id INTEGER NULL
    CHECK (variant_id > 0),

  evidence_type TEXT NOT NULL
    CHECK (evidence_type IN (
      'goods_value_breakdown',
      'consignment_grouping',
      'dispatch_country',
      'warehouse_allocation',
      'customs_origin',
      'hs_code',
      'importer_of_record',
      'delivery_terms',
      'border_charges_payer',
      'carrier_fees'
    )),

  evidence_value TEXT NOT NULL
    CHECK (
      char_length(evidence_value) BETWEEN 1 AND 400
    ),

  source_kind TEXT NOT NULL
    CHECK (source_kind IN (
      'cj_supplier_message',
      'cj_product_listing',
      'carrier_document',
      'customs_broker_document',
      'operator_note'
    )),

  source_reference TEXT NOT NULL
    CHECK (
      char_length(source_reference) BETWEEN 1 AND 300
    ),

  note TEXT NOT NULL DEFAULT ''
    CHECK (char_length(note) <= 500),

  verification_status TEXT NOT NULL
    DEFAULT 'unverified'
    CHECK (verification_status = 'unverified'),

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS
  yearbe_cj_import_evidence_session_idx
ON yearbe_cj_import_evidence (
  checkout_id,
  checkout_revision,
  created_at DESC,
  id DESC
);
