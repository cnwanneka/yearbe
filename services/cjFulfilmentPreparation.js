
"use strict";

// Creates a database-only CJ order plan from an authenticated checkout review.
// NO cjRequest/fetch/Stripe calls. NO real or sandbox CJ orders are submitted.

const crypto = require("node:crypto");
const { Pool } = require("pg");

const HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const host = process.env.CJ_PUBLIC_DB_HOST || "localhost";
const port = Number(process.env.CJ_PUBLIC_DB_PORT || 5432);
const configured =
  HOSTS.has(host) && Number.isInteger(port) && port >= 1 && port <= 65535 &&
  process.env.CJ_PUBLIC_DB_NAME === "yearbe_live" &&
  process.env.CJ_PUBLIC_DB_USER === "yearbe_cj_reader" &&
  !!process.env.CJ_PUBLIC_DB_PASSWORD &&
  process.env.CJ_CHECKOUT_DB_USER === "yearbe_cj_checkout_writer" &&
  !!process.env.CJ_CHECKOUT_DB_PASSWORD;

const common = {
  host,
  port,
  database: "yearbe_live",
  ssl: false,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
  max: 3
};
const reader = configured ? new Pool({
  ...common,
  user: "yearbe_cj_reader",
  password: process.env.CJ_PUBLIC_DB_PASSWORD,
  options: "-c default_transaction_read_only=on"
}) : null;
const writer = configured ? new Pool({
  ...common,
  user: "yearbe_cj_checkout_writer",
  password: process.env.CJ_CHECKOUT_DB_PASSWORD
}) : null;

const BLOCKERS = Object.freeze([
  "The review quote is provisional, not a final customer-payable price.",
  "Destination-specific VAT and import charges are not approved.",
  "CJ's actual dispatch origin and guaranteed available inventory are unconfirmed.",
  "A verified delivery address and recipient details have not been collected.",
  "A successful Stripe payment has not been independently verified.",
  "CJ supplier order creation and payment remain disabled."
]);

class FulfilmentPlanError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = "FulfilmentPlanError";
    this.status = status;
  }
}

function decimalPence(value) {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)\.\d{2}$/.test(value)) {
    return null;
  }
  const amount = Number(value.replace(".", ""));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

function getCredentials(body) {
  const checkoutId = body?.checkoutId;
  const checkoutToken = body?.checkoutToken;
  if (
    typeof checkoutId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutId) ||
    typeof checkoutToken !== "string" ||
    !/^[0-9a-f]{64}$/.test(checkoutToken)
  ) {
    throw new FulfilmentPlanError("Invalid checkout review reference.", 400);
  }
  return {
    checkoutId: checkoutId.toLowerCase(),
    tokenHash: crypto.createHash("sha256").update(checkoutToken).digest("hex")
  };
}

function formatPlan(row, reused) {
  return {
    success: true,
    checkoutId: row.checkout_id,
    orderNumber: row.order_number,
    status: "blocked_pending_compliance",
    reused,
    quantity: row.quantity,
    destination: row.destination,
    origin: row.origin,
    shippingMethod: row.shipping_method,
    estimatedTotalGBP: (row.estimated_total_pence / 100).toFixed(2),
    currency: "GBP",
    checkoutExpiresAt: row.checkout_expires_at,
    provisionalOnly: true,
    readyForPayment: false,
    paymentAllowed: false,
    dispatchAllowed: false,
    supplierOrderCreated: false,
    stripePaymentIntentCreated: false,
    cjOrderId: null,
    blockers: [...BLOCKERS]
  };
}

async function prepareCJFulfilmentPlan(body) {
  if (!reader || !writer) {
    throw new FulfilmentPlanError("Fulfilment preparation is not configured.", 503);
  }
  const { checkoutId, tokenHash } = getCredentials(body);

  // Authenticate using the already stored hashed checkout token.
  const found = await writer.query(`
    SELECT checkout_id, product_id, variant_id, quantity,
           destination, postcode, estimated_total_pence,
           quote_snapshot, status, tax_status, shipping_status,
           payment_allowed, final_customer_payable_pence,
           stripe_payment_intent_id, cj_order_id, expires_at
    FROM yearbe_cj_public_checkout_reviews
    WHERE checkout_id = $1 AND access_token_hash = $2
    LIMIT 1
  `, [checkoutId, tokenHash]);

  if (found.rowCount !== 1) {
    throw new FulfilmentPlanError("Checkout review not found.", 404);
  }
  const review = found.rows[0];
  const snapshot = review.quote_snapshot;

  // Fail closed on expiry, unknown identity, or a changed payment/tax state.
  if (
    new Date(review.expires_at).getTime() <= Date.now() ||
    review.status !== "review_required" ||
    review.tax_status !== "unverified" ||
    review.shipping_status !== "unverified" ||
    review.payment_allowed !== false ||
    review.final_customer_payable_pence !== null ||
    review.stripe_payment_intent_id !== null ||
    review.cj_order_id !== null ||
    !snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) ||
    snapshot.variantId !== review.variant_id ||
    snapshot.quantity !== review.quantity ||
    snapshot.destination !== review.destination ||
    snapshot.origin !== "CN" ||
    snapshot.currency !== "GBP" ||
    snapshot.paymentAllowed !== false ||
    snapshot.retailTaxVerified !== false ||
    snapshot.importChargesVerified !== false ||
    snapshot.dispatchConfirmed !== false ||
    decimalPence(snapshot.estimatedTotalGBP) !== review.estimated_total_pence ||
    !Number.isInteger(review.quantity) || review.quantity < 1 || review.quantity > 20 ||
    typeof snapshot.shippingMethod !== "string" ||
    !snapshot.shippingMethod.trim() || snapshot.shippingMethod.length > 50
  ) {
    throw new FulfilmentPlanError(
      "Checkout review is expired or cannot be used to prepare fulfilment."
    );
  }

  // Look up the real supplier identifiers SERVER-SIDE. Do not trust the browser.
  const catalogue = await reader.query(`
    SELECT p.cj_product_id, v.cj_variant_id, v.sku
    FROM cj_products p
    JOIN cj_variants v ON v.product_id = p.id
    WHERE p.id = $1 AND v.id = $2
      AND p.status = 'draft' AND p.availability_state = 'found'
      AND p.availability_checked_at >= NOW() - INTERVAL '24 hours'
      AND p.variants_synced_at >= NOW() - INTERVAL '24 hours'
      AND p.inventory_synced_at >= NOW() - INTERVAL '24 hours'
      AND v.variant_availability_state = 'found'
      AND v.variant_availability_checked_at >= NOW() - INTERVAL '24 hours'
      AND v.stock_checked_at >= NOW() - INTERVAL '24 hours'
      AND v.reported_stock_quantity >= $3
    LIMIT 1
  `, [review.product_id, review.variant_id, review.quantity]);

  if (catalogue.rowCount !== 1) {
    throw new FulfilmentPlanError("Product availability has changed; refresh checkout.");
  }
  const item = catalogue.rows[0];
  if (
    typeof item.cj_product_id !== "string" || !item.cj_product_id ||
    typeof item.cj_variant_id !== "string" || !item.cj_variant_id ||
    item.cj_variant_id.length > 50 ||
    typeof item.sku !== "string" || !item.sku.trim()
  ) {
    throw new FulfilmentPlanError("Supplier variant identity is unavailable.");
  }

  // CJ Create Order V2 has a 50-character orderNumber limit.
  // This reference stays identical across retries of the same checkout.
  const orderNumber = `YB-CJ-${checkoutId}`;

  // NOT a valid/sufficient CJ order request; no customer shipping address,
  // final taxes, payment or confirmed dispatch origin exists yet.
  // Sandbox is explicitly 1 so this draft cannot be mistaken for live intent.
  const draftPayload = {
    interface: "/shopping/order/createOrderV2",
    complete: false,
    submitAllowed: false,
    knownFields: {
      orderNumber,
      isSandbox: 1,
      payType: 3,
      orderFlow: 1,
      shopLogisticsType: 2,
      shippingZip: review.postcode,
      shippingCountryCode: review.destination,
      fromCountryCode: "CN",
      logisticName: snapshot.shippingMethod,
      products: [{
        vid: item.cj_variant_id,
        quantity: review.quantity,
        storeLineItemId: `${checkoutId}-1`
      }]
    },
    missingRequiredShippingFields: [
      "shippingCountry", "shippingProvince", "shippingCity",
      "shippingCustomerName", "shippingAddress"
    ],
    furtherApprovals: [
      "verified_customer_payment", "final_customer_tax_and_price",
      "confirmed_dispatch_origin", "fulfilment_terms_and_supplier_cost"
    ]
  };

  // INSERT-only idempotency. A concurrent or repeated request for the same
  // checkout returns the existing plan. No state is ever promoted to payable.
  const inserted = await writer.query(`
    INSERT INTO yearbe_cj_fulfilment_plans (
      checkout_id, order_number, product_id, variant_id,
      cj_product_id, cj_variant_id, supplier_sku, quantity,
      destination, shipping_method, estimated_total_pence,
      draft_payload, checkout_expires_at
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13
    ) ON CONFLICT (checkout_id) DO NOTHING
    RETURNING *
  `, [
    checkoutId, orderNumber, review.product_id, review.variant_id,
    item.cj_product_id, item.cj_variant_id, item.sku, review.quantity,
    review.destination, snapshot.shippingMethod, review.estimated_total_pence,
    JSON.stringify(draftPayload), review.expires_at
  ]);

  if (inserted.rowCount === 1) {
    return formatPlan(inserted.rows[0], false);
  }

  const existing = await writer.query(`
    SELECT * FROM yearbe_cj_fulfilment_plans
    WHERE checkout_id = $1
  `, [checkoutId]);
  if (existing.rowCount !== 1) {
    throw new FulfilmentPlanError("Unable to recover existing fulfilment plan.", 503);
  }
  const row = existing.rows[0];
  if (
    row.order_number !== orderNumber ||
    row.variant_id !== review.variant_id ||
    row.quantity !== review.quantity ||
    row.destination !== review.destination ||
    row.estimated_total_pence !== review.estimated_total_pence ||
    row.cj_variant_id !== item.cj_variant_id ||
    row.shipping_method !== snapshot.shippingMethod ||
    row.status !== "blocked_pending_compliance" ||
    row.payment_verified !== false ||
    row.dispatch_allowed !== false ||
    row.supplier_order_created !== false ||
    row.cj_order_id !== null
  ) {
    throw new FulfilmentPlanError("Existing fulfilment plan requires manual review.");
  }
  return formatPlan(row, true);
}

module.exports = { prepareCJFulfilmentPlan, FulfilmentPlanError };
