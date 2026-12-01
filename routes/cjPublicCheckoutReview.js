
"use strict";

// Public CJ checkout preparation only. No final tax calculation,
// Stripe PaymentIntent creation or CJ supplier-order submission.
const express = require("express");
const rateLimit = require("express-rate-limit");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { getProductQuote } = require("../services/cjPricing");

const router = express.Router();
const HOSTS = ["localhost", "127.0.0.1", "::1"];
const CATALOGUE_DB = "yearbe_live";
const READER = "yearbe_cj_reader";
const WRITER = "yearbe_cj_checkout_writer";

const host = process.env.CJ_PUBLIC_DB_HOST || "localhost";
const port = Number(process.env.CJ_PUBLIC_DB_PORT || 5432);
const correctlyConfigured =
  HOSTS.includes(host) && Number.isInteger(port) && port > 0 && port <= 65535 &&
  process.env.CJ_PUBLIC_DB_NAME === CATALOGUE_DB &&
  process.env.CJ_PUBLIC_DB_USER === READER &&
  Boolean(process.env.CJ_PUBLIC_DB_PASSWORD) &&
  process.env.CJ_CHECKOUT_DB_USER === WRITER &&
  Boolean(process.env.CJ_CHECKOUT_DB_PASSWORD);

const reader = correctlyConfigured ? new Pool({
  host, port, database: CATALOGUE_DB, user: READER,
  password: process.env.CJ_PUBLIC_DB_PASSWORD, ssl: false,
  options: "-c default_transaction_read_only=on",
  connectionTimeoutMillis: 5000, max: 3
}) : null;

const writer = correctlyConfigured ? new Pool({
  host, port, database: CATALOGUE_DB, user: WRITER,
  password: process.env.CJ_CHECKOUT_DB_PASSWORD, ssl: false,
  connectionTimeoutMillis: 5000, max: 2
}) : null;

router.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 6,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Content-Type-Options", "nosniff");
  if (
    !reader || !writer || !process.env.CJ_API_KEY ||
    (process.env.NODE_ENV === "production" &&
      (process.env.YEARBE_CJ_PUBLIC_CATALOGUE !== "1" ||
       process.env.YEARBE_CJ_PUBLIC_CHECKOUT_REVIEW !== "1"))
  ) {
    return res.status(503).json({
      success: false,
      error: "CJ checkout review is not configured."
    });
  }
  next();
});

// This SQL gate matches the browse-only product eligibility requirements,
// but adds freshness checks for checkout preparation.
const ELIGIBLE = `
  p.status = 'draft'
  AND p.availability_state = 'found'
  AND p.availability_checked_at >= NOW() - INTERVAL '24 hours'
  AND p.variants_synced_at >= NOW() - INTERVAL '24 hours'
  AND p.inventory_synced_at >= NOW() - INTERVAL '24 hours'
  AND v.variant_availability_state = 'found'
  AND v.variant_availability_checked_at >= NOW() - INTERVAL '24 hours'
  AND v.stock_checked_at >= NOW() - INTERVAL '24 hours'
  AND v.cost_gbp_updated_at >= NOW() - INTERVAL '72 hours'
  AND v.cost_gbp_updated_at >= p.variants_synced_at
  AND v.reported_stock_quantity > 0
  AND v.supplier_price_usd > 0
  AND v.cost_gbp > 0
  AND v.usd_to_gbp_rate > 0
`;

function isValidPostcode(destination, raw) {
  const postcode = raw.trim().toUpperCase();
  if (postcode.length > 20 || !/^[A-Z0-9 -]*$/.test(postcode)) return false;
  if (destination !== "GB") return true;
  const compact = postcode.replace(/\s+/g, "");
  if (/^(BT|JE|GY|IM)/.test(compact)) return false;
  return /^(GIR0AA|(?:[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}))$/.test(compact);
}

function amountPence(value) {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)\.\d{2}$/.test(value)) {
    return null;
  }
  const n = Number(value.replace(".", ""));
  return Number.isSafeInteger(n) && n > 0 && n < 2147483647 ? n : null;
}

function validSupplierQuote(q, quantity, destination, expectedMethod) {
  return q && q.previewOnly === true && q.readOnly === true &&
    q.quoteStatus === "provisional" && q.paymentAllowed === false &&
    q.readyForPayment === false && q.stripePaymentIntentCreated === false &&
    q.supplierOrderCreated === false && q.finalRetailTaxVerified === false &&
    q.shippingAndImportFeesVerified === false &&
    q.finalCustomerPayablePence === null &&
    q.quantity === quantity && q.destination === destination &&
    q.origin === "CN" && q.currency === "GBP" &&
    typeof q.shippingMethod === "string" && q.shippingMethod.length > 0 &&
    q.shippingMethod === expectedMethod &&
    amountPence(q.sellingPriceGBP) !== null;
}

let active = false;
let nextAllowed = 0;

router.post("/prepare", async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => ![
        "variantId", "quantity", "destination", "postcode", "shippingMethod"
      ].includes(key))) {
    return res.status(400).json({ success: false, error: "Invalid checkout selection." });
  }

  const { variantId, quantity, destination, postcode = "", shippingMethod } = body;
  if (!Number.isSafeInteger(variantId) || variantId < 1 || variantId > 2147483647 ||
      !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20 ||
      typeof destination !== "string" || !/^[A-Z]{2}$/.test(destination) ||
      typeof postcode !== "string" || !isValidPostcode(destination, postcode) ||
      typeof shippingMethod !== "string" || !shippingMethod.trim() ||
      shippingMethod.length > 100) {
    return res.status(400).json({
      success: false,
      error: "Select a valid product, shipping method and delivery postcode."
    });
  }

  if (active || Date.now() < nextAllowed) {
    res.set("Retry-After", "8");
    return res.status(429).json({
      success: false,
      error: "A checkout review was just requested. Please try again shortly."
    });
  }

  active = true;
  nextAllowed = Date.now() + 8000;
  try {
    const productResult = await reader.query(`
      SELECT p.id AS product_id, p.name, v.sku
      FROM cj_variants v
      JOIN cj_products p ON p.id = v.product_id
      WHERE v.id = $1 AND ${ELIGIBLE}
      LIMIT 1
    `, [variantId]);

    if (productResult.rowCount !== 1 || !productResult.rows[0].sku) {
      return res.status(409).json({
        success: false,
        error: "Product, price or inventory needs refreshing before checkout review."
      });
    }

    const product = productResult.rows[0];
    // Requote on the server, ignoring all browser prices and approval flags.
    const quote = await getProductQuote({
      sku: product.sku,
      variantId,
      quantity,
      destination,
      postcode: postcode.trim().toUpperCase(),
      origin: "CN",
      preferredMethod: shippingMethod.trim(),
      dbPool: reader
    });

    if (!validSupplierQuote(quote, quantity, destination, shippingMethod.trim())) {
      throw new Error("Supplier quote did not meet preview-only requirements");
    }

    const checkoutId = crypto.randomUUID();
    const checkoutToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const quotedAt = new Date();
    const estimatedTotalPence = amountPence(quote.sellingPriceGBP);

    // Snapshot stores only information the shopper can already see.
    // No supplier margin, CJ supplier cost, address or card data.
    const snapshot = {
      product: product.name,
      variantId,
      quantity,
      currency: "GBP",
      estimatedTotalGBP: quote.sellingPriceGBP,
      shippingMethod: quote.shippingMethod,
      transitTime: quote.transitTime,
      fulfilmentMode: quote.fulfilmentMode,
      requiresProcurement: quote.requiresProcurement === true,
      origin: "CN",
      destination,
      retailTaxVerified: false,
      importChargesVerified: false,
      dispatchConfirmed: false,
      paymentAllowed: false
    };

    await writer.query(`
      INSERT INTO yearbe_cj_public_checkout_reviews (
        checkout_id, access_token_hash, product_id, variant_id, quantity,
        destination, postcode, quoted_at, quote_snapshot,
        estimated_total_pence, expires_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
    `, [
      checkoutId,
      crypto.createHash("sha256").update(checkoutToken).digest("hex"),
      product.product_id,
      variantId,
      quantity,
      destination,
      postcode.trim().toUpperCase(),
      quotedAt,
      JSON.stringify(snapshot),
      estimatedTotalPence,
      expiresAt
    ]);

    return res.status(201).json({
      success: true,
      status: "review_required",
      checkoutId,
      checkoutToken, // Only returned to the creating browser; never logged.
      expiresAt: expiresAt.toISOString(),
      ...snapshot,
      finalCustomerPayablePence: null,
      paymentAllowed: false,
      readyForPayment: false,
      stripePaymentIntentCreated: false,
      supplierOrderCreated: false,
      blockers: [
        "UK or destination-specific retail VAT treatment has not been approved.",
        "The goods-only intrinsic value and actual consignment grouping are not established.",
        "Importer of record, final customs charges and DDP obligations are not verified.",
        "Final delivery cost and physical dispatch allocation are not confirmed.",
        ...(quote.requiresProcurement ? ["CJ factory stock requires procurement and is not reserved."] : []),
        "No payment can be taken or CJ supplier order placed in review mode."
      ]
    });
  } catch (error) {
    console.error("CJ checkout preparation failed:", error.message);
    return res.status(503).json({
      success: false,
      error: "Checkout review unavailable. Refresh the supplier quote or inventory."
    });
  } finally {
    active = false;
  }
});

router.post("/status", async (req, res) => {
  const { checkoutId, checkoutToken } = req.body || {};
  if (typeof checkoutId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutId) ||
      typeof checkoutToken !== "string" || !/^[0-9a-f]{64}$/.test(checkoutToken)) {
    return res.status(400).json({ success: false, error: "Invalid checkout reference." });
  }
  try {
    const hash = crypto.createHash("sha256").update(checkoutToken).digest("hex");
    const result = await writer.query(`
      SELECT checkout_id, status, quote_snapshot, expires_at,
             payment_allowed, final_customer_payable_pence
      FROM yearbe_cj_public_checkout_reviews
      WHERE checkout_id = $1 AND access_token_hash = $2
      LIMIT 1
    `, [checkoutId.toLowerCase(), hash]);
    if (result.rowCount !== 1) {
      return res.status(404).json({ success: false, error: "Checkout review not found." });
    }
    const record = result.rows[0];
    return res.json({
      success: true,
      status: new Date(record.expires_at).getTime() <= Date.now()
        ? "expired" : record.status,
      checkoutId: record.checkout_id,
      expiresAt: record.expires_at,
      ...record.quote_snapshot,
      paymentAllowed: false,
      finalCustomerPayablePence: null
    });
  } catch (error) {
    console.error("CJ checkout review lookup failed:", error.message);
    return res.status(503).json({ success: false, error: "Checkout status unavailable." });
  }
});

module.exports = router;
