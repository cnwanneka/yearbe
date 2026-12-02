
"use strict";

/*
  LOCAL SANDBOX EXERCISE ONLY. NOT A CUSTOMER CHECKOUT.

  Run:
  node scripts/cjStripeCJSandbox.js --run <checkout-uuid> --sandbox-only

  Stripe TEST PaymentIntent -> verified Stripe API response
  -> CJ SANDBOX order.

  No live money or real supplier fulfilment occurs.
  Uncertain submissions are never retried automatically.
*/

require("dotenv").config();

const crypto = require("node:crypto");
const { Pool } = require("pg");
const Stripe = require("stripe");
const { cjRequest } = require("../services/cjApi");
const {
  calculateCJLandedCost
} = require("../services/cjFinalLandedCost");

const checkoutId = process.argv[3];

const localHosts = new Set([
  "localhost",
  "127.0.0.1",
  "::1"
]);

const dbHost =
  process.env.CJ_PUBLIC_DB_HOST || "localhost";

const cjBase =
  process.env.CJ_API_BASE_URL ||
  "https://developers.cjdropshipping.com/api2.0/v1";

function stop(message) {
  throw new Error(message);
}

if (
  process.argv[2] !== "--run" ||
  process.argv[4] !== "--sandbox-only" ||
  process.argv.length !== 5 ||
  typeof checkoutId !== "string" ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(checkoutId)
) {
  stop(
    "Usage: node scripts/cjStripeCJSandbox.js --run <checkout-uuid> --sandbox-only"
  );
}

// Hard stop unless this is explicitly a local test workflow.
if (
  process.env.NODE_ENV === "production" ||
  process.env.YEARBE_CJ_SANDBOX_PIPELINE !== "1" ||
  !String(process.env.STRIPE_SECRET_KEY || "")
    .startsWith("sk_test_") ||
  !process.env.CJ_API_KEY ||
  cjBase.replace(/\/$/, "") !==
    "https://developers.cjdropshipping.com/api2.0/v1" ||
  !localHosts.has(dbHost) ||
  process.env.CJ_PUBLIC_DB_NAME !== "yearbe_live" ||
  process.env.CJ_SANDBOX_DB_USER !==
    "yearbe_cj_sandbox_worker" ||
  !process.env.CJ_SANDBOX_DB_PASSWORD ||
  !/^[a-fA-F0-9]{64}$/.test(
    process.env.CJ_DELIVERY_ENCRYPTION_KEY || ""
  )
) {
  stop(
    "Sandbox controls not satisfied. No Stripe or CJ API call made."
  );
}

const pool = new Pool({
  host: dbHost,
  port: Number(process.env.CJ_PUBLIC_DB_PORT || 5432),
  database: "yearbe_live",
  user: "yearbe_cj_sandbox_worker",
  password: process.env.CJ_SANDBOX_DB_PASSWORD,
  ssl: false,
  max: 2,
  connectionTimeoutMillis: 5000
});

const stripe = new Stripe(
  process.env.STRIPE_SECRET_KEY
);

const key = Buffer.from(
  process.env.CJ_DELIVERY_ENCRYPTION_KEY,
  "hex"
);

function decryptAddress(row) {
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    row.encryption_iv
  );

  decipher.setAAD(
    Buffer.from(checkoutId.toLowerCase(), "utf8")
  );

  decipher.setAuthTag(row.encryption_tag);

  const clear = Buffer.concat([
    decipher.update(row.encrypted_address),
    decipher.final()
  ]);

  const address = JSON.parse(
    clear.toString("utf8")
  );

  clear.fill(0);

  // Do not send real customer details to a test supplier order.
  if (
    !String(address.email || "")
      .toLowerCase()
      .endsWith(".invalid") ||
    !/\b(test|example|sandbox)\b/i
      .test(address.recipientName || "") ||
    !/\b(test|example|sandbox)\b/i
      .test(address.addressLine1 || "")
  ) {
    stop(
      "Use FICTIONAL recipient/address details and an .invalid email for CJ sandbox testing."
    );
  }

  return address;
}

function countryName(country) {
  return new Intl.DisplayNames(
    ["en-GB"],
    { type: "region" }
  ).of(country);
}

function buildSandboxPayload(order, address) {
  if (
    address.countryCode !== order.destination.trim() ||
    address.postcode.replace(/\s+/g, "").toUpperCase() !==
      order.postcode.replace(/\s+/g, "").toUpperCase()
  ) {
    stop(
      "Delivery country/postcode differs from the saved freight quote."
    );
  }

  if (
    order.plan_origin !== "CN" ||
    !order.cj_variant_id ||
    !order.shipping_method ||
    order.quantity < 1 ||
    order.quantity > 20
  ) {
    stop(
      "Saved supplier-plan identity is incomplete."
    );
  }

  return {
    orderNumber: order.order_number,

    // Always a CJ sandbox order.
    isSandbox: 1,

    payType: 3,
    orderFlow: 1,
    shopLogisticsType: 2,

    shippingCountryCode: order.destination.trim(),
    shippingCountry: countryName(
      order.destination.trim()
    ),

    shippingProvince: address.province,
    shippingCity: address.city,
    shippingCustomerName: address.recipientName,
    shippingAddress: address.addressLine1,

    ...(address.addressLine2
      ? { shippingAddress2: address.addressLine2 }
      : {}),

    shippingZip: address.postcode,
    shippingPhone: address.phone,
    email: address.email,

    fromCountryCode: "CN",
    logisticName: order.shipping_method,

    products: [{
      vid: order.cj_variant_id,
      quantity: order.quantity,
      storeLineItemId: `${checkoutId}-1`
    }]
  };
}

async function loadCheckout() {
  const res = await pool.query(`
    SELECT
      r.checkout_id,
      r.status AS review_status,
      r.destination,
      r.postcode,
      r.expires_at,
      r.estimated_total_pence,
      r.payment_allowed,
      r.final_customer_payable_pence,
      r.tax_status,
      r.shipping_status,
      r.stripe_payment_intent_id,
      r.cj_order_id,

      p.order_number,
      p.cj_variant_id,
      p.quantity,
      p.origin AS plan_origin,
      p.shipping_method,
      p.estimated_total_pence AS plan_total,
      p.status AS plan_status,
      p.dispatch_allowed,
      p.payment_verified,
      p.supplier_order_created,

      a.encrypted_address,
      a.encryption_iv,
      a.encryption_tag,
      a.country_code,
      a.address_status,
      a.expires_at AS address_expires

    FROM yearbe_cj_public_checkout_reviews r

    JOIN yearbe_cj_fulfilment_plans p
      USING (checkout_id)

    JOIN yearbe_cj_delivery_addresses a
      USING (checkout_id)

    WHERE r.checkout_id = $1
  `, [checkoutId]);

  if (res.rowCount !== 1) {
    stop(
      "No complete checkout/plan/encrypted-address record found."
    );
  }

  const r = res.rows[0];

  if (
    new Date(r.expires_at).getTime() <= Date.now() ||
    new Date(r.address_expires).getTime() <= Date.now() ||
    r.review_status !== "review_required" ||
    r.plan_status !== "blocked_pending_compliance" ||
    r.address_status !== "collected_unverified" ||
    r.tax_status !== "unverified" ||
    r.shipping_status !== "unverified" ||
    r.payment_allowed !== false ||
    r.dispatch_allowed !== false ||
    r.payment_verified !== false ||
    r.supplier_order_created !== false ||
    r.final_customer_payable_pence !== null ||
    r.stripe_payment_intent_id !== null ||
    r.cj_order_id !== null ||
    r.estimated_total_pence !== r.plan_total ||
    !/^YB-CJ-[0-9a-f-]{36}$/i.test(r.order_number) ||
    r.order_number !==
      `YB-CJ-${checkoutId.toLowerCase()}`
  ) {
    stop(
      "Checkout plan expired or its immutable payment/fulfilment safeguards changed."
    );
  }

  return r;
}

async function main() {
  const db = await pool.query(`
    SELECT current_database() AS name
  `);

  if (db.rows[0].name !== "yearbe_live") {
    stop("Wrong database.");
  }

  const order = await loadCheckout();
  const address = decryptAddress(order);

  const payload = buildSandboxPayload(
    order,
    address
  );

  if (payload.isSandbox !== 1) {
    stop(
      "Only CJ sandbox submissions are permitted."
    );
  }

  // Verify that the real tax decision remains blocked.
  const landed = calculateCJLandedCost({
    checkout: {
      destination: order.destination.trim(),
      estimatedTotalPence: order.estimated_total_pence
    }
  });

  if (
    landed.paymentAllowed !== false ||
    landed.finalCustomerPayablePence !== null
  ) {
    stop(
      "Unexpected final-price decision. Review required."
    );
  }

  // The unique checkout ID prevents duplicate attempts.
  const claimed = await pool.query(`
    INSERT INTO yearbe_cj_sandbox_runs
      (checkout_id, order_number, amount_pence, status)

    VALUES ($1, $2, $3, 'stripe_in_flight')

    ON CONFLICT (checkout_id) DO NOTHING

    RETURNING checkout_id
  `, [
    checkoutId,
    order.order_number,
    order.estimated_total_pence
  ]);

  if (claimed.rowCount !== 1) {
    const prev = await pool.query(`
      SELECT status, cj_sandbox_order_id
      FROM yearbe_cj_sandbox_runs
      WHERE checkout_id = $1
    `, [checkoutId]);

    stop(
      `Already attempted: ${prev.rows[0]?.status || "unknown"}. ` +
      "Do not retry automatically; inspect Stripe/CJ and reconcile first."
    );
  }

  // Stripe TEST MODE ONLY.
  // This uses the provisional value for a sandbox exercise,
  // NOT a legally approved customer-payable amount.
  const intent = await stripe.paymentIntents.create({
    amount: order.estimated_total_pence,
    currency: "gbp",
    payment_method_types: ["card"],
    payment_method: "pm_card_visa",
    confirm: true,

    metadata: {
      source: "yearbe_cj_sandbox_exercise",
      checkout_id: checkoutId.toLowerCase(),
      order_number: order.order_number
    }

  }, {
    idempotencyKey:
      `yb-cj-sandbox-payment-${checkoutId.toLowerCase()}`
  });

  // Confirm the payment using a fresh authenticated
  // server-to-server request to Stripe.
  const verified = await stripe.paymentIntents.retrieve(
    intent.id
  );

  if (
    verified.livemode !== false ||
    verified.status !== "succeeded" ||
    verified.currency !== "gbp" ||
    verified.amount !== order.estimated_total_pence ||
    verified.amount_received !== order.estimated_total_pence ||
    verified.metadata?.checkout_id !==
      checkoutId.toLowerCase() ||
    verified.metadata?.order_number !== order.order_number ||
    verified.metadata?.source !==
      "yearbe_cj_sandbox_exercise"
  ) {
    stop(
      "Stripe TEST payment was not verified. Check dashboard; no CJ call made."
    );
  }

  await pool.query(`
    UPDATE yearbe_cj_sandbox_runs

    SET
      status = 'stripe_confirmed',
      stripe_payment_intent_id = $2,
      stripe_verified_at = NOW(),
      updated_at = NOW()

    WHERE checkout_id = $1
      AND status = 'stripe_in_flight'
  `, [
    checkoutId,
    verified.id
  ]);

  // Claim the supplier-order submission once.
  const claimOrder = await pool.query(`
    UPDATE yearbe_cj_sandbox_runs

    SET
      status = 'cj_in_flight',
      updated_at = NOW()

    WHERE checkout_id = $1
      AND status = 'stripe_confirmed'

    RETURNING checkout_id
  `, [checkoutId]);

  if (claimOrder.rowCount !== 1) {
    stop(
      "CJ submission claim failed; no CJ request made."
    );
  }

  // Only fictional details and CJ sandbox mode are used.
  const result = await cjRequest(
    "/shopping/order/createOrderV3",
    "POST",
    payload
  );

  if (
    !result ||
    typeof result !== "object" ||
    !String(result.orderId || "").trim() ||
    (
      result.orderNumber &&
      result.orderNumber !== order.order_number
    )
  ) {
    stop(
      "CJ sandbox reply is unconfirmed. Reconcile before any retry."
    );
  }

  await pool.query(`
    UPDATE yearbe_cj_sandbox_runs

    SET
      status = 'sandbox_created',
      cj_sandbox_order_id = $2,
      updated_at = NOW()

    WHERE checkout_id = $1
      AND status = 'cj_in_flight'
  `, [
    checkoutId,
    String(result.orderId)
  ]);

  console.log(
    "Stripe TEST payment verified from Stripe API."
  );

  console.log(
    "CJ SANDBOX order created (no real fulfilment)."
  );

  console.log(
    "Supplier reference:",
    order.order_number
  );

  console.log(
    "CJ sandbox order ID:",
    String(result.orderId)
  );

  console.log(
    "Live tax, payments and orders remain DISABLED."
  );
}

main()
  .catch(err => {
    console.error(
      "STOP:",
      err.message
    );

    console.error(
      "If the run was claimed, do NOT rerun it automatically. " +
      "Inspect the audit row and both dashboards before reconciliation."
    );

    process.exitCode = 1;
  })
  .finally(() => pool.end());
