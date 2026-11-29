
"use strict";

const pool = require("../database/db");
const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

// Supplier-reported information is NOT independently verified.
// This service cannot approve VAT, stock or customer payments.

const EVIDENCE_TYPES = Object.freeze([
  "goods_value_breakdown",
  "consignment_grouping",
  "dispatch_country",
  "warehouse_allocation",
  "customs_origin",
  "hs_code",
  "importer_of_record",
  "delivery_terms",
  "border_charges_payer",
  "carrier_fees"
]);

const SOURCE_KINDS = Object.freeze([
  "cj_supplier_message",
  "cj_product_listing",
  "carrier_document",
  "customs_broker_document",
  "operator_note"
]);

const MAX_RECORDS_PER_REVISION = 50;

function requireLocalPreview() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "")
      .startsWith("sk_test_")
  ) {
    throw new CheckoutSessionError(
      "CJ evidence entry is unavailable outside local test mode",
      503
    );
  }
}

function snapshotPence(snapshot) {
  const value = snapshot?.totalGBP;

  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d*)\.\d{2}$/.test(value)
  ) {
    return null;
  }

  const pence = Number(value.replace(".", ""));

  return Number.isSafeInteger(pence) ? pence : null;
}

function assertValidCheckout(row, revision) {
  if (!row) {
    throw new CheckoutSessionError(
      "Checkout session not found",
      404
    );
  }

  if (
    row.revision !== revision ||
    row.status !== "preview_validated" ||
    row.not_expired !== true ||
    row.preview_only !== true ||
    row.payment_allowed !== false ||
    row.currency !== "GBP" ||
    !Number.isSafeInteger(row.amount_pence) ||
    row.amount_pence <= 0 ||
    row.validation_snapshot?.success !== true ||
    row.validation_snapshot?.validated !== true ||
    snapshotPence(row.validation_snapshot) !==
      row.amount_pence ||
    !Array.isArray(row.checkout_request?.items)
  ) {
    throw new CheckoutSessionError(
      "Checkout requires a fresh valid supplier quote before recording evidence",
      409
    );
  }
}

function cleanText(value, name, max, optional = false) {
  if (
    optional &&
    (
      value === null ||
      value === undefined ||
      value === ""
    )
  ) {
    return "";
  }

  if (typeof value !== "string") {
    throw new CheckoutSessionError(
      `${name} must be text`,
      400
    );
  }

  const cleaned = value.trim();

  if (
    (!optional && !cleaned) ||
    cleaned.length > max ||
    /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(cleaned)
  ) {
    throw new CheckoutSessionError(
      `${name} is missing or too long`,
      400
    );
  }

  return cleaned;
}

function validateEntry(body, checkout) {
  const evidenceType = body.evidenceType;
  const sourceKind = body.sourceKind;

  if (
    !EVIDENCE_TYPES.includes(evidenceType) ||
    !SOURCE_KINDS.includes(sourceKind)
  ) {
    throw new CheckoutSessionError(
      "Unknown evidence or source type",
      400
    );
  }

  const evidenceValue = cleanText(
    body.evidenceValue,
    "Evidence value",
    400
  );

  const sourceReference = cleanText(
    body.sourceReference,
    "Source reference",
    300
  );

  const note = cleanText(
    body.note,
    "Note",
    500,
    true
  );

  const variantId =
    body.variantId === undefined ||
    body.variantId === null ||
    body.variantId === ""
      ? null
      : body.variantId;

  if (
    variantId !== null &&
    (
      !Number.isSafeInteger(variantId) ||
      variantId < 1 ||
      !checkout.checkout_request.items.some(
        item => item?.variantId === variantId
      )
    )
  ) {
    throw new CheckoutSessionError(
      "Evidence variant is not in this checkout",
      400
    );
  }

  // Do not store secret API keys or bearer tokens.
  const combined = [
    evidenceValue,
    sourceReference,
    note
  ].join("\n");

  if (
    /(?:sk_(?:live|test)_[A-Za-z0-9]+|Bearer\s+[A-Za-z0-9._-]{12,}|api[_ -]?key\s*[:=])/i
      .test(combined)
  ) {
    throw new CheckoutSessionError(
      "Do not store credentials in evidence",
      400
    );
  }

  return {
    variantId,
    evidenceType,
    evidenceValue,
    sourceKind,
    sourceReference,
    note
  };
}

function mapRow(row) {
  return {
    id: String(row.id),
    variantId: row.variant_id,
    evidenceType: row.evidence_type,
    evidenceValue: row.evidence_value,
    sourceKind: row.source_kind,
    sourceReference: row.source_reference,
    note: row.note,
    verificationStatus: "unverified",
    recordedAt: new Date(row.created_at).toISOString()
  };
}

// Caller must already authenticate and lock the checkout.
// This method only reads evidence, never calculates taxes.

async function listStoredImportEvidence(
  client,
  checkoutId,
  revision
) {
  const result = await client.query(`
    SELECT
      id,
      variant_id,
      evidence_type,
      evidence_value,
      source_kind,
      source_reference,
      note,
      created_at
    FROM yearbe_cj_import_evidence
    WHERE checkout_id = $1
      AND checkout_revision = $2
      AND verification_status = 'unverified'
    ORDER BY created_at DESC, id DESC
    LIMIT $3
  `, [
    String(checkoutId),
    revision,
    MAX_RECORDS_PER_REVISION
  ]);

  return result.rows.map(mapRow);
}

async function withCheckout(body, work) {
  requireLocalPreview();

  const {
    checkoutId,
    tokenHash
  } = getCheckoutAccess(body);

  const revision = body.checkoutRevision;

  if (
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    throw new CheckoutSessionError(
      "Valid checkout revision required",
      400
    );
  }

  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    await client.query(
      "SET LOCAL lock_timeout = '5s'"
    );

    await client.query(
      "SET LOCAL statement_timeout = '8s'"
    );

    const result = await client.query(`
      SELECT
        checkout_id,
        revision,
        status,
        preview_only,
        payment_allowed,
        currency,
        amount_pence,
        checkout_request,
        validation_snapshot,
        (expires_at > NOW()) AS not_expired
      FROM yearbe_cj_checkout_sessions
      WHERE checkout_id = $1
        AND access_token_hash = $2
      FOR UPDATE
    `, [
      checkoutId,
      tokenHash
    ]);

    const checkout = result.rows[0];

    assertValidCheckout(checkout, revision);

    const response = await work(
      client,
      checkout
    );

    await client.query("COMMIT");
    transactionOpen = false;

    return response;

  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {
        // Connection may already be closed.
      }
    }

    if (error.code === "55P03") {
      throw new CheckoutSessionError(
        "Checkout is busy. Please retry.",
        409
      );
    }

    throw error;

  } finally {
    client.release();
  }
}

function commonResponse(checkout, mode) {
  return {
    success: true,
    mode,
    checkoutId: checkout.checkout_id,
    checkoutRevision: checkout.revision,
    evidenceVerificationStatus: "unverified",
    previewOnly: true,
    paymentAllowed: false,
    readyForPayment: false,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false,
    importShippingVerified: false,
    approvedForPayment: false
  };
}

async function listCJImportEvidence(body = {}) {
  return withCheckout(
    body,
    async (client, checkout) => {
      const records = await listStoredImportEvidence(
        client,
        checkout.checkout_id,
        checkout.revision
      );

      return {
        ...commonResponse(
          checkout,
          "cj_import_evidence_list"
        ),
        readOnly: true,
        records,
        evidenceCount: records.length
      };
    }
  );
}

async function addCJImportEvidence(body = {}) {
  return withCheckout(
    body,
    async (client, checkout) => {
      const entry = validateEntry(
        body,
        checkout
      );

      const countResult = await client.query(`
        SELECT COUNT(*)::integer AS count
        FROM yearbe_cj_import_evidence
        WHERE checkout_id = $1
          AND checkout_revision = $2
      `, [
        String(checkout.checkout_id),
        checkout.revision
      ]);

      if (
        countResult.rows[0].count >=
        MAX_RECORDS_PER_REVISION
      ) {
        throw new CheckoutSessionError(
          "Evidence limit reached for this checkout revision",
          409
        );
      }

      const saved = await client.query(`
        INSERT INTO yearbe_cj_import_evidence (
          checkout_id,
          checkout_revision,
          variant_id,
          evidence_type,
          evidence_value,
          source_kind,
          source_reference,
          note
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING
          id,
          variant_id,
          evidence_type,
          evidence_value,
          source_kind,
          source_reference,
          note,
          created_at
      `, [
        String(checkout.checkout_id),
        checkout.revision,
        entry.variantId,
        entry.evidenceType,
        entry.evidenceValue,
        entry.sourceKind,
        entry.sourceReference,
        entry.note
      ]);

      return {
        ...commonResponse(
          checkout,
          "cj_import_evidence_recorded"
        ),
        evidenceCount:
          countResult.rows[0].count + 1,
        record: mapRow(saved.rows[0]),
        note:
          "Manual evidence recorded; independent verification is still required."
      };
    }
  );
}

module.exports = {
  EVIDENCE_TYPES,
  SOURCE_KINDS,
  listStoredImportEvidence,
  listCJImportEvidence,
  addCJImportEvidence
};
