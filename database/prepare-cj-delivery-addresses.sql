
-- Apply only to your local yearbe_live database, after the fulfilment-plans migration.
-- An address is tied to exactly one existing, immutable checkout fulfilment plan.
-- Personally identifying data is AES-256-GCM encrypted in Node before INSERT.
-- This table cannot turn a checkout into a paid/dispatchable order.
BEGIN;

CREATE TABLE IF NOT EXISTS yearbe_cj_delivery_addresses (
  checkout_id UUID PRIMARY KEY
    REFERENCES yearbe_cj_fulfilment_plans(checkout_id) ON DELETE CASCADE,
  encryption_version SMALLINT NOT NULL DEFAULT 1
    CHECK (encryption_version = 1),
  encrypted_address BYTEA NOT NULL
    CHECK (OCTET_LENGTH(encrypted_address) BETWEEN 16 AND 8192),
  encryption_iv BYTEA NOT NULL
    CHECK (OCTET_LENGTH(encryption_iv) = 12),
  encryption_tag BYTEA NOT NULL
    CHECK (OCTET_LENGTH(encryption_tag) = 16),
  address_fingerprint CHAR(64) NOT NULL
    CHECK (address_fingerprint ~ '^[0-9a-f]{64}$'),
  country_code CHAR(2) NOT NULL
    CHECK (country_code ~ '^[A-Z]{2}$'),
  address_status TEXT NOT NULL DEFAULT 'collected_unverified'
    CHECK (address_status = 'collected_unverified'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_cj_delivery_address_expiry
  ON yearbe_cj_delivery_addresses(expires_at);

-- Only the checkout-writer account can insert a new encrypted address.
-- It can check a fingerprint for idempotent retries, but cannot read
-- ciphertext or change/delete any saved address.
GRANT INSERT ON yearbe_cj_delivery_addresses TO yearbe_cj_checkout_writer;
GRANT SELECT (checkout_id, address_fingerprint, country_code, created_at)
  ON yearbe_cj_delivery_addresses TO yearbe_cj_checkout_writer;

COMMIT;
