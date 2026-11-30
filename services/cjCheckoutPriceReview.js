
"use strict";

const pool = require("../database/db");
const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

// Merchant choice: Option A, delivery INCLUDED in the provisional price.
// This is a display policy only, NOT permission to take payment.
// Do not derive a goods-only customs value or VAT amount from this policy.
const PRICE_DISPLAY_POLICY = "delivery_included";

function requirePreviewMode() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")
  ) {
    throw new CheckoutSessionError(
      "CJ checkout price review is unavailable outside test mode",
      503
    );
  }
}

function toPence(value) {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d*)\.\d{2}$/.test(value)
  ) {
    return null;
  }

  const pence = Number(value.replace(".", ""));
  return Number.isSafeInteger(pence) && pence > 0 && pence <= 2147483647
    ? pence
    : null;
}

function assertPreviewSession(row, revision) {
  const snapshot = row?.validation_snapshot;

  if (
    !row ||
    row.revision !== revision ||
    row.status !== "preview_validated" ||
    row.not_expired !== true ||
    row.preview_only !== true ||
    row.payment_allowed !== false ||
    row.currency !== "GBP" ||
    !Number.isSafeInteger(row.amount_pence) ||
    row.amount_pence <= 0 ||
    row.amount_pence > 2147483647 ||
    !snapshot ||
    snapshot.success !== true ||
    snapshot.validated !== true ||
    snapshot.previewOnly !== true ||
    snapshot.paymentAllowed !== false ||
    snapshot.currency !== "GBP" ||
    snapshot.quoteStatus !== "provisional" ||
    snapshot.finalCustomerPayablePence !== null ||
    toPence(snapshot.totalGBP) !== row.amount_pence
  ) {
    throw new CheckoutSessionError(
      "Checkout is expired, changed or has an invalid provisional quote",
      409
    );
  }
}

function reconcileLines(row) {
  const request = row.checkout_request;
  const snapshot = row.validation_snapshot;
  const requested = request?.items;
  const validated = snapshot.items;

  if (
    !request ||
    request.destination !== snapshot.destination ||
    !Array.isArray(requested) ||
    !Array.isArray(validated) ||
    requested.length < 1 ||
    requested.length > 5 ||
    requested.length !== validated.length
  ) {
    throw new CheckoutSessionError(
      "Stored checkout lines are inconsistent; revalidate the basket",
      409
    );
  }

  const byVariant = new Map();

  for (const line of requested) {
    if (
      !line ||
      !Number.isSafeInteger(line.variantId) ||
      line.variantId < 1 ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > 20 ||
      typeof line.shippingMethod !== "string" ||
      !line.shippingMethod.trim() ||
      byVariant.has(line.variantId)
    ) {
      throw new CheckoutSessionError("Invalid stored checkout basket", 409);
    }

    byVariant.set(line.variantId, line);
  }

  let sumPence = 0;
  const seen = new Set();
  const lines = [];

  for (const verified of validated) {
    const original = byVariant.get(verified?.variantId);
    const amount = toPence(verified?.totalGBP);

    if (
      !original ||
      seen.has(verified.variantId) ||
      original.quantity !== verified.quantity ||
      original.shippingMethod !== verified.shippingMethod ||
      request.destination !== verified.destination ||
      typeof verified.origin !== "string" ||
      !/^[A-Z]{2}$/.test(verified.origin) ||
      verified.paymentAllowed !== false ||
      verified.inventoryReserved !== false ||
      verified.quoteStatus !== "provisional" ||
      amount === null
    ) {
      throw new CheckoutSessionError(
        "Stored checkout line changed; revalidate the basket",
        409
      );
    }

    seen.add(verified.variantId);
    sumPence += amount;

    if (!Number.isSafeInteger(sumPence) || sumPence > 2147483647) {
      throw new CheckoutSessionError("Invalid stored basket total", 409);
    }

    lines.push({
      variantId: verified.variantId,
      quantity: verified.quantity,
      shippingMethod: verified.shippingMethod,
      fulfilmentMode: verified.fulfilmentMode || null,
      requiresProcurement: verified.requiresProcurement === true,
      quotedLineTotalPence: amount,
      quotedLineTotalGBP: (amount / 100).toFixed(2),

      // Each displayed line already includes estimated delivery.
      provisionalDeliveredLinePricePence: amount,
      deliveryIncludedInDisplayedPrice: true,
      additionalDeliveryChargePence: 0,

      // A bundled line price is NOT a goods-only customs valuation.
      customerRetailGoodsPence: null,
      customerRetailDeliveryPence: null,
      finalRetailTaxPence: null
    });
  }

  if (sumPence !== row.amount_pence) {
    throw new CheckoutSessionError(
      "Validated line amounts do not match the stored checkout total",
      409
    );
  }

  return lines;
}

async function checkCJCheckoutPriceReview(body = {}) {
  requirePreviewMode();

  const { checkoutId, tokenHash } = getCheckoutAccess(body);
  const revision = body.checkoutRevision;

  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new CheckoutSessionError("Valid checkout revision required", 400);
  }

  // A consistent, authenticated database read; no writes or CJ API calls.
  const result = await pool.query(`
    SELECT checkout_id, revision, status, preview_only,
           payment_allowed, currency, amount_pence,
           checkout_request, validation_snapshot,
           expires_at, (expires_at > NOW()) AS not_expired
    FROM yearbe_cj_checkout_sessions
    WHERE checkout_id = $1 AND access_token_hash = $2
  `, [checkoutId, tokenHash]);

  if (result.rowCount !== 1) {
    throw new CheckoutSessionError("Checkout session not found", 404);
  }

  const row = result.rows[0];
  assertPreviewSession(row, revision);
  const lines = reconcileLines(row);

  return {
    success: true,
    mode: "cj_checkout_price_integrity_preview",
    status: "retail_allocation_required",
    checkoutId: row.checkout_id,
    checkoutRevision: row.revision,
    expiresAt: row.expires_at,
    currency: "GBP",
    destination: row.checkout_request.destination,
    lines,
    trustedQuotedTotalPence: row.amount_pence,
    trustedQuotedTotalGBP: (row.amount_pence / 100).toFixed(2),
    quotedTotalIncludesEstimatedDelivery: true,

    // Option A is explicitly selected and applied ON THE SERVER.
    priceDisplayPolicy: PRICE_DISPLAY_POLICY,
    deliveryIncludedInDisplayedPrice: true,
    provisionalDeliveredTotalPence: row.amount_pence,
    provisionalDeliveredTotalGBP: (row.amount_pence / 100).toFixed(2),
    additionalDeliveryChargePence: 0,

    // Do not pretend that £0 extra delivery means £0 delivery cost,
    // or that a bundled selling price determines customs/VAT treatment.
    customerRetailGoodsTotalPence: null,
    customerRetailDeliveryTotalPence: null,
    consignmentIntrinsicGoodsValuePence: null,
    finalRetailTaxPence: null,
    finalCustomerPayablePence: null,
    retailGoodsAndDeliveryAllocationVerified: false,
    finalRetailTaxVerified: false,
    inventoryReserved: false,
    supplierAvailabilityConfirmed: false,

    blockers: [
      "The delivery-included total is provisional, not an amount authorised for payment.",
      "No separate delivery fee is added in this preview; CJ freight is already factored into the provisional price.",
      "The bundled retail price does not establish a separately identifiable goods-only customs value.",
      "For UK import threshold purposes, bundled transport costs may be part of the intrinsic value; obtain the correct consignment valuation and VAT review.",
      "Consignment grouping, dispatch location, actual shipping terms and customer-facing taxes remain unverified.",
      "Supplier stock is not reserved. Stripe payments and CJ supplier orders remain disabled."
    ],
    previewOnly: true,
    readOnly: true,
    paymentAllowed: false,
    readyForPayment: false,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false
  };
}

module.exports = { checkCJCheckoutPriceReview };
