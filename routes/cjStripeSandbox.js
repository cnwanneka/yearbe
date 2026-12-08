"use strict";

// Independent, localhost-only Stripe TEST authorisation. It is NEVER a sale.
const express = require("express");
const crypto = require("node:crypto");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");

// Match the PUBLIC CJ basket's yearbe_live, SELECT-only catalogue connection.
// The independent £1 Stripe connection test does not need this database.
const publicHost = process.env.CJ_PUBLIC_DB_HOST || "localhost";
const publicPort = Number(process.env.CJ_PUBLIC_DB_PORT || 5432);
const publicReady =
  ["localhost", "127.0.0.1", "::1"].includes(publicHost) &&
  Number.isInteger(publicPort) && publicPort > 0 && publicPort <= 65535 &&
  process.env.CJ_PUBLIC_DB_NAME === "yearbe_live" &&
  process.env.CJ_PUBLIC_DB_USER === "yearbe_cj_reader" &&
  Boolean(process.env.CJ_PUBLIC_DB_PASSWORD);
const publicPool = publicReady
  ? new Pool({
      host: publicHost,
      port: publicPort,
      database: "yearbe_live",
      user: "yearbe_cj_reader",
      password: process.env.CJ_PUBLIC_DB_PASSWORD,
      ssl: false,
      max: 2,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      options: "-c default_transaction_read_only=on"
    })
  : null;
const { getProductQuote } = require("../services/cjPricing");
const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GBP = /^(0|[1-9]\d*)\.\d{2}$/;

function enabled() {
  return process.env.NODE_ENV !== "production" &&
    process.env.YEARBE_CATALOGUE_PREVIEW === "1" &&
    String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_");
}
const stripe = enabled() ? require("stripe")(process.env.STRIPE_SECRET_KEY) : null;

router.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (!enabled() || !stripe ||
    !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) {
    return res.status(503).json({ success: false, error: "Local test mode only." });
  }
  next();
});

function valid(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
    Object.keys(body).some(k => !["checkoutId", "items", "destination", "postcode"].includes(k))) return false;
  if (!UUID.test(body.checkoutId || "") ||
    !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 5 ||
    !/^[A-Z]{2}$/.test(body.destination || "") ||
    typeof body.postcode !== "string" || body.postcode.length > 20 ||
    (body.destination === "GB" && !/^(?!BT|JE|GY|IM)(?:GIR\s?0AA|[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})$/i.test(body.postcode.trim())) ||
    (body.postcode.trim() && !/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(body.postcode.trim()))) return false;
  const ids = new Set();
  return body.items.every(i => {
    if (!i || typeof i !== "object" || Array.isArray(i) ||
      Object.keys(i).some(k => !["variantId", "quantity", "shippingMethod"].includes(k)) ||
      !Number.isSafeInteger(i.variantId) || i.variantId < 1 || i.variantId > 2147483647 ||
      ids.has(i.variantId) ||
      !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 20 ||
      typeof i.shippingMethod !== "string" ||
      !i.shippingMethod.trim() || i.shippingMethod.length > 100) return false;
    ids.add(i.variantId);
    return true;
  });
}
let running = false;
let nextAt = 0;

router.post("/prepare", async (req, res) => {
  if (!publicPool) {
    return res.status(503).json({
      success: false,
      error: "Public CJ catalogue reader is not configured. Basket Stripe tests require the yearbe_live read-only catalogue."
    });
  }
  if (!valid(req.body)) return res.status(400).json({
    success: false, error: "Invalid CJ sandbox basket."
  });
  if (running || Date.now() < nextAt) {
    res.set("Retry-After", "10");
    return res.status(429).json({ success: false, error: "Sandbox quote is busy." });
  }
  running = true;
  nextAt = Date.now() + 10000;
  try {
    const { checkoutId, items, destination, postcode } = req.body;
    const records = await publicPool.query(
      "SELECT v.id, v.sku FROM cj_variants v JOIN cj_products p ON p.id=v.product_id " +
      "WHERE v.id=ANY($1::integer[]) AND p.status='draft' " +
      "AND p.availability_state='found' " +
      "AND p.availability_checked_at>=NOW()-INTERVAL '24 hours' " +
      "AND p.variants_synced_at>=NOW()-INTERVAL '24 hours' " +
      "AND p.inventory_synced_at>=NOW()-INTERVAL '24 hours' " +
      "AND v.variant_availability_state='found' " +
      "AND v.variant_availability_checked_at>=NOW()-INTERVAL '24 hours' " +
      "AND v.stock_checked_at>=NOW()-INTERVAL '24 hours' " +
      "AND v.cost_gbp_updated_at>=NOW()-INTERVAL '72 hours' " +
      "AND v.reported_stock_quantity>0 AND v.supplier_price_usd>0 " +
      "AND v.cost_gbp>0 AND v.usd_to_gbp_rate>0",
      [items.map(i => i.variantId)]
    );
    if (records.rowCount !== items.length) {
      return res.status(409).json({
        success: false, error: "Refresh CJ stock and supplier prices first."
      });
    }
    const sku = new Map(records.rows.map(r => [r.id, r.sku]));
    let amountPence = 0;
    for (const item of items) {
      const q = await getProductQuote({
        sku: sku.get(item.variantId),
        variantId: item.variantId,
        quantity: item.quantity,
        destination,
        postcode: postcode.trim().toUpperCase(),
        preferredMethod: item.shippingMethod.trim(),
        origin: "CN",
        dbPool: publicPool
      });
      if (!q || q.previewOnly !== true || q.readOnly !== true ||
        q.paymentAllowed !== false || q.readyForPayment !== false ||
        q.quoteStatus !== "provisional" || q.finalRetailTaxVerified !== false ||
        q.shippingAndImportFeesVerified !== false ||
        q.finalCustomerPayablePence !== null ||
        q.stripePaymentIntentCreated !== false || q.supplierOrderCreated !== false ||
        q.currency !== "GBP" || q.destination !== destination ||
        q.quantity !== item.quantity ||
        q.shippingMethod !== item.shippingMethod.trim() ||
        typeof q.sellingPriceGBP !== "string" || !GBP.test(q.sellingPriceGBP)) {
        throw new Error("Invalid provisional supplier quote.");
      }
      amountPence += Number(q.sellingPriceGBP.replace(".", ""));
      if (!Number.isSafeInteger(amountPence) || amountPence < 1 ||
        amountPence > 100000000) throw new Error("Invalid sandbox amount.");
    }
    const fingerprint = crypto.createHash("sha256")
      .update(JSON.stringify({items: [...items].sort((a,b)=>a.variantId-b.variantId),
        destination, postcode: postcode.trim().toUpperCase()}))
      .digest("hex");

    // Stripe test-only; manual capture prevents automatic capture.
    // Never record this as a CJ paid order or trigger supplier fulfilment.
    const intent = await stripe.paymentIntents.create({
      amount: amountPence, currency: "gbp",
      payment_method_types: ["card"], capture_method: "manual",
      description: "Yearbe CJ SANDBOX - no sale, no capture, no fulfilment",
      metadata: {
        source: "yearbe_cj_sandbox",
        checkout_id: checkoutId.toLowerCase(),
        selection_hash: fingerprint
      }
    }, {idempotencyKey: "yearbe-cj-sandbox-" + checkoutId.toLowerCase()});

    if (intent.livemode !== false || intent.capture_method !== "manual" ||
      intent.amount !== amountPence || intent.currency !== "gbp" ||
      intent.metadata?.selection_hash !== fingerprint ||
      intent.metadata?.checkout_id !== checkoutId.toLowerCase() ||
      intent.metadata?.source !== "yearbe_cj_sandbox" ||
      !intent.client_secret) {
      throw new Error("Stripe test intent does not match the verified basket.");
    }
    return res.json({
      success: true, sandboxOnly: true, livemode: false,
      paymentAllowed: false, supplierOrderCreated: false,
      captureMethod: "manual", checkoutId,
      intentId: intent.id, clientSecret: intent.client_secret,
      amountPence, currency: "GBP",
      estimatedTotalGBP: (amountPence/100).toFixed(2),
      combinedFreightVerified: false, finalRetailTaxVerified: false,
      message: "TEST authorisation only. Not a retail price, customer payment or CJ order."
    });
  } catch (e) {
    console.error("CJ Stripe sandbox:", e.message);
    return res.status(503).json({ success: false,
      error: "Unable to prepare Stripe sandbox. Check local CJ and Stripe test setup." });
  } finally {
    running = false;
  }
});

// Readiness probe: reports configuration without exposing any credentials
// or calling Stripe, CJ or PostgreSQL.
router.get("/health", (req, res) => {
  return res.json({
    success: true,
    sandboxOnly: true,
    livemode: false,
    localOnly: true,
    stripeTestSecretConfigured: true,
    customerPaymentAllowed: false,
    supplierOrderAllowed: false
  });
});

// Independent Stripe connection check. Uses an exact fixed £1.00 TEST
// authorisation so it can be exercised with no CJ product or warehouse stock.
// No browser-supplied amount, no catalogue lookup and no supplier order.
router.post("/connection-test/prepare", async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !UUID.test(body.checkoutId || "")) {
    return res.status(400).json({
      success: false, error: "Invalid Stripe connection-test reference."
    });
  }
  try {
    const checkoutId = body.checkoutId.toLowerCase();
    const intent = await stripe.paymentIntents.create({
      amount: 100,
      currency: "gbp",
      payment_method_types: ["card"],
      capture_method: "manual",
      description: "Yearbe CJ local Stripe connection test only - NOT a sale",
      metadata: {
        source: "yearbe_cj_sandbox",
        checkout_id: checkoutId,
        purpose: "independent_connection_test"
      }
    }, {
      idempotencyKey: "yearbe-cj-connection-" + checkoutId
    });
    if (intent.livemode !== false || intent.amount !== 100 ||
        intent.currency !== "gbp" || intent.capture_method !== "manual" ||
        intent.metadata?.source !== "yearbe_cj_sandbox" ||
        intent.metadata?.checkout_id !== checkoutId ||
        intent.metadata?.purpose !== "independent_connection_test" ||
        !intent.client_secret) {
      throw new Error("Stripe connection-test intent verification failed.");
    }
    return res.json({
      success: true, sandboxOnly: true, livemode: false,
      paymentAllowed: false, supplierOrderCreated: false,
      captureMethod: "manual", checkoutId,
      intentId: intent.id, clientSecret: intent.client_secret,
      amountPence: 100, currency: "GBP", estimatedTotalGBP: "1.00",
      combinedFreightVerified: false, finalRetailTaxVerified: false,
      message: "TEST MODE ONLY: fixed £1 authorisation, automatically cancelled after status verification. No CJ quote, sale or fulfilment."
    });
  } catch (error) {
    console.error("CJ Stripe connection test failed:", error.message);
    return res.status(503).json({
      success: false,
      error: "Stripe connection test unavailable. Check your Stripe test keys and local backend."
    });
  }
});

router.post("/status", async (req, res) => {
  const {intentId, checkoutId} = req.body || {};
  if (!/^pi_[A-Za-z0-9]+$/.test(intentId || "") || !UUID.test(checkoutId || "")) {
    return res.status(400).json({success:false,error:"Invalid sandbox reference."});
  }
  try {
    const intent = await stripe.paymentIntents.retrieve(intentId);
    if (intent.livemode !== false || intent.capture_method !== "manual" ||
      intent.metadata?.source !== "yearbe_cj_sandbox" ||
      intent.metadata?.checkout_id !== checkoutId.toLowerCase()) {
      return res.status(404).json({success:false,error:"Sandbox intent unavailable."});
    }
    const authorised = intent.status === "requires_capture";
    // Release the test authorisation immediately; never capture it.
    if (authorised) {
      const cancelled = await stripe.paymentIntents.cancel(intent.id, {
        cancellation_reason: "requested_by_customer"
      });
      if (cancelled.livemode !== false || cancelled.status !== "canceled") {
        throw new Error("Sandbox cancellation could not be verified.");
      }
    }
    return res.json({
      success:true, sandboxOnly:true,
      status: authorised ? "cancelled_after_test_authorisation" : intent.status,
      authorised, captured:false, supplierOrderCreated:false,
      paymentAllowed:false
    });
  } catch(e) {
    return res.status(503).json({success:false,error:"Unable to verify sandbox status."});
  }
});
module.exports = router;
