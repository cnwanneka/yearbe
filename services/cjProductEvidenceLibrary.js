
"use strict";

const pool = require("../database/db");
const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

// Permanent supplier-reported evidence, scoped to product/variant/shipping method.
// ALL entries remain unverified. This service never calls Stripe or CJ, never
// updates checkouts or payments and never sets tax/stock/payment approval flags.
const TYPES = Object.freeze([
  "goods_value_breakdown", "consignment_grouping", "dispatch_country",
  "warehouse_allocation", "customs_origin", "hs_code",
  "importer_of_record", "delivery_terms", "border_charges_payer",
  "carrier_fees"
]);
const SOURCES = Object.freeze([
  "cj_supplier_message", "cj_product_listing", "carrier_document",
  "customs_broker_document", "operator_note"
]);
const SCOPES = Object.freeze(["variant", "product", "shipping_service"]);
const MAX_VIEW = 200;
const MAX_PER_SCOPE = 200;

function fail(message, status = 400) {
  throw new CheckoutSessionError(message, status);
}

function requirePreview() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")
  ) fail("Product evidence library is available in local test mode only", 503);
}

function clean(value, label, max, optional = false) {
  if (optional && (value === undefined || value === null || value === "")) {
    return "";
  }
  if (typeof value !== "string") fail(`${label} must be text`);
  const text = value.trim();
  if ((!optional && !text) || text.length > max ||
      /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(text)) {
    fail(`${label} is missing or invalid`);
  }
  return text;
}

function safePence(snapshot) {
  const total = snapshot?.totalGBP;
  if (typeof total !== "string" || !/^(0|[1-9]\d*)\.\d{2}$/.test(total)) {
    return null;
  }
  const pennies = Number(total.replace(".", ""));
  return Number.isSafeInteger(pennies) ? pennies : null;
}

function assertCheckout(row, revision) {
  if (!row) fail("Checkout session not found", 404);
  if (
    row.revision !== revision || row.status !== "preview_validated" ||
    row.not_expired !== true || row.preview_only !== true ||
    row.payment_allowed !== false || row.currency !== "GBP" ||
    !Number.isSafeInteger(row.amount_pence) || row.amount_pence <= 0 ||
    row.validation_snapshot?.success !== true ||
    row.validation_snapshot?.validated !== true ||
    safePence(row.validation_snapshot) !== row.amount_pence ||
    !Array.isArray(row.checkout_request?.items) ||
    row.checkout_request.items.length === 0 ||
    !/^[A-Z]{2}$/.test(row.checkout_request?.destination || "")
  ) fail("A fresh, valid preview checkout is required", 409);
}

async function findContext(client, row) {
  const items = row.checkout_request.items;
  if (items.length > 30) fail("Too many basket lines for evidence review", 409);
  const ids = [...new Set(items.map(item => item?.variantId))];
  if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
    fail("Invalid stored variant identifiers", 409);
  }
  const result = await client.query(`
    SELECT v.id AS variant_id, v.product_id, v.sku, p.name AS product_name
    FROM cj_variants v
    JOIN cj_products p ON p.id = v.product_id
    WHERE v.id = ANY($1::integer[]) AND p.status = 'draft'
  `, [ids]);
  if (result.rows.length !== ids.length) {
    fail("A basket variant is missing from the CJ catalogue", 409);
  }
  const variants = result.rows.map(r => ({
    variantId: r.variant_id,
    productId: r.product_id,
    sku: r.sku,
    productName: r.product_name
  }));
  const shippingMethods = [...new Set(items.map(item => item?.shippingMethod)
    .filter(value => typeof value === "string" && value.trim())
    .map(value => value.trim()))];
  if (shippingMethods.some(value => value.length > 100)) {
    fail("Stored shipping method is too long", 409);
  }
  return {
    destinationCountry: row.checkout_request.destination,
    variants,
    shippingMethods
  };
}

function responseBase(row) {
  return {
    success: true,
    checkoutId: row.checkout_id,
    checkoutRevision: row.revision,
    verificationStatus: "unverified",
    previewOnly: true,
    paymentAllowed: false,
    readyForPayment: false,
    importShippingVerified: false,
    finalRetailTaxVerified: false,
    approvedForPayment: false,
    inventoryReserved: false,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false
  };
}

function recordFromRow(row) {
  return {
    id: String(row.id),
    scopeType: row.scope_type,
    productId: row.product_id,
    variantId: row.variant_id,
    shippingMethod: row.shipping_method,
    destinationCountry: row.destination_country?.trim(),
    productName: row.product_name || null,
    variantSku: row.variant_sku || null,
    evidenceType: row.evidence_type,
    evidenceValue: row.evidence_value,
    sourceKind: row.source_kind,
    sourceReference: row.source_reference,
    sourceDate: row.source_date
      ? new Date(row.source_date).toISOString().slice(0, 10)
      : null,
    note: row.note,
    verificationStatus: "unverified",
    recordedAt: new Date(row.recorded_at).toISOString()
  };
}

async function authenticated(body, work) {
  requirePreview();
  const { checkoutId, tokenHash } = getCheckoutAccess(body);
  const revision = body.checkoutRevision;
  if (!Number.isSafeInteger(revision) || revision < 1) {
    fail("Valid checkout revision required");
  }

  const client = await pool.connect();
  let open = false;
  try {
    await client.query("BEGIN");
    open = true;
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '8s'");
    const session = await client.query(`
      SELECT checkout_id, revision, status, preview_only, payment_allowed,
             currency, amount_pence, checkout_request, validation_snapshot,
             (expires_at > NOW()) AS not_expired
      FROM yearbe_cj_checkout_sessions
      WHERE checkout_id = $1 AND access_token_hash = $2
      FOR UPDATE
    `, [checkoutId, tokenHash]);
    const row = session.rows[0];
    assertCheckout(row, revision);
    const context = await findContext(client, row);
    const result = await work(client, row, context);
    await client.query("COMMIT");
    open = false;
    return result;
  } catch (error) {
    if (open) {
      try { await client.query("ROLLBACK"); } catch (_) { /* closed */ }
    }
    if (error.code === "55P03" || error.code === "57014") {
      fail("Checkout is busy. Please retry.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function listCJProductEvidence(body = {}) {
  return authenticated(body, async (client, row, context) => {
    const ids = context.variants.map(v => v.variantId);
    const products = [...new Set(context.variants.map(v => v.productId))];
    const result = await client.query(`
      SELECT e.*, p.name AS product_name, v.sku AS variant_sku
      FROM yearbe_cj_product_evidence e
      LEFT JOIN cj_products p ON p.id = e.product_id
      LEFT JOIN cj_variants v ON v.id = e.variant_id
      WHERE e.destination_country = $1
        AND e.verification_status = 'unverified'
        AND (
          (e.scope_type = 'variant' AND e.variant_id = ANY($2::integer[]))
          OR (e.scope_type = 'product' AND e.product_id = ANY($3::integer[]))
          OR (e.scope_type = 'shipping_service' AND e.shipping_method = ANY($4::text[]))
        )
      ORDER BY e.recorded_at DESC, e.id DESC
      LIMIT $5
    `, [context.destinationCountry, ids, products, context.shippingMethods, MAX_VIEW + 1]);
    const truncated = result.rows.length > MAX_VIEW;
    const records = result.rows.slice(0, MAX_VIEW).map(recordFromRow);
    return {
      ...responseBase(row),
      mode: "cj_product_evidence_library_list",
      readOnly: true,
      persistent: true,
      context,
      records,
      shownCount: records.length,
      truncated,
      disclaimer: "Reusable supplier/operator statements, NOT independent tax, customs or shipment verification."
    };
  });
}

function validateEntry(body, context) {
  if (!SCOPES.includes(body.scopeType) ||
      !TYPES.includes(body.evidenceType) ||
      !SOURCES.includes(body.sourceKind)) {
    fail("Invalid scope, evidence type or source");
  }
  const evidenceValue = clean(body.evidenceValue, "Reported information", 400);
  const sourceReference = clean(body.sourceReference, "Source reference", 300);
  const note = clean(body.note, "Note", 500, true);
  const values = `${evidenceValue}\n${sourceReference}\n${note}`;
  if (/(?:sk_(?:live|test)_[A-Za-z0-9]+|Bearer\s+[A-Za-z0-9._-]{12,}|api[_ -]?key\s*[:=])/i.test(values)) {
    fail("Do not store credentials or access tokens as evidence");
  }

  let sourceDate = null;
  if (body.sourceDate !== null && body.sourceDate !== undefined && body.sourceDate !== "") {
    if (typeof body.sourceDate !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(body.sourceDate)) {
      fail("Source date must be YYYY-MM-DD");
    }
    const parsed = new Date(`${body.sourceDate}T00:00:00Z`);
    if (!Number.isFinite(parsed.valueOf()) ||
        parsed.toISOString().slice(0, 10) !== body.sourceDate ||
        parsed.valueOf() > Date.now()) {
      fail("Invalid or future source date");
    }
    sourceDate = body.sourceDate;
  }

  let productId = null;
  let variantId = null;
  let shippingMethod = null;
  if (body.scopeType === "shipping_service") {
    // Do not attach product-specific customs or pricing claims to all users
    // of a delivery method.
    const serviceTypes = [
      "delivery_terms", "border_charges_payer", "carrier_fees",
      "consignment_grouping"
    ];
    if (!serviceTypes.includes(body.evidenceType)) {
      fail("Evidence type cannot apply to a general shipping method");
    }
    shippingMethod = clean(body.shippingMethod, "Shipping method", 100);
    if (!context.shippingMethods.includes(shippingMethod)) {
      fail("Shipping method is not in this checkout");
    }
  } else {
    if (!Number.isSafeInteger(body.variantId) || body.variantId < 1) {
      fail("Select a basket variant");
    }
    const variant = context.variants.find(v => v.variantId === body.variantId);
    if (!variant) fail("Variant is not in the authenticated checkout");
    productId = variant.productId;
    variantId = body.scopeType === "variant" ? variant.variantId : null;
  }
  return {
    scopeType: body.scopeType, productId, variantId, shippingMethod,
    evidenceType: body.evidenceType, evidenceValue,
    sourceKind: body.sourceKind, sourceReference, sourceDate, note
  };
}

async function addCJProductEvidence(body = {}) {
  return authenticated(body, async (client, row, context) => {
    const entry = validateEntry(body, context);
    const counter = await client.query(`
      SELECT COUNT(*)::integer AS total
      FROM yearbe_cj_product_evidence
      WHERE scope_type = $1
        AND product_id IS NOT DISTINCT FROM $2
        AND variant_id IS NOT DISTINCT FROM $3
        AND shipping_method IS NOT DISTINCT FROM $4
        AND destination_country = $5
    `, [entry.scopeType, entry.productId, entry.variantId,
      entry.shippingMethod, context.destinationCountry]);
    if (counter.rows[0].total >= MAX_PER_SCOPE) {
      fail("Evidence limit reached for this scope", 409);
    }
    const saved = await client.query(`
      INSERT INTO yearbe_cj_product_evidence (
        scope_type, product_id, variant_id, shipping_method,
        destination_country, evidence_type, evidence_value,
        source_kind, source_reference, source_date, note
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `, [entry.scopeType, entry.productId, entry.variantId,
      entry.shippingMethod, context.destinationCountry,
      entry.evidenceType, entry.evidenceValue, entry.sourceKind,
      entry.sourceReference, entry.sourceDate, entry.note]);
    return {
      ...responseBase(row),
      mode: "cj_product_evidence_library_recorded",
      persistent: true,
      record: recordFromRow(saved.rows[0]),
      note: "Recorded as unverified. Existing checkout, VAT and stock blockers are unchanged."
    };
  });
}

module.exports = {
  listCJProductEvidence,
  addCJProductEvidence
};
