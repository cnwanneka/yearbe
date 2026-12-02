
"use strict";

// Delivery contact details for an EXISTING, authenticated CJ fulfilment plan.
// The saved address is encrypted before being written to PostgreSQL.
// No CJ/Stripe calls, no final tax calculation, no supplier orders.

const crypto = require("node:crypto");
const { Pool } = require("pg");

const DATABASE = "yearbe_live";
const USER = "yearbe_cj_checkout_writer";
const HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const host = process.env.CJ_PUBLIC_DB_HOST || "localhost";
const port = Number(process.env.CJ_PUBLIC_DB_PORT || 5432);
const keyHex = process.env.CJ_DELIVERY_ENCRYPTION_KEY || "";
const enabled = HOSTS.has(host) &&
  Number.isInteger(port) && port >= 1 && port <= 65535 &&
  process.env.CJ_PUBLIC_DB_NAME === DATABASE &&
  process.env.CJ_CHECKOUT_DB_USER === USER &&
  Boolean(process.env.CJ_CHECKOUT_DB_PASSWORD) &&
  /^[0-9a-fA-F]{64}$/.test(keyHex);

const writer = enabled ? new Pool({
  host, port, database: DATABASE, user: USER,
  password: process.env.CJ_CHECKOUT_DB_PASSWORD,
  ssl: false, max: 3, connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000
}) : null;

const masterKey = enabled ? Buffer.from(keyHex, "hex") : null;
const fingerprintKey = enabled
  ? crypto.createHmac("sha256", masterKey)
      .update("yearbe-cj-delivery-fingerprint-v1").digest()
  : null;

class DeliveryAddressError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "DeliveryAddressError";
    this.status = status;
  }
}

function clean(value, label, min, max, required = true) {
  if (typeof value !== "string") {
    throw new DeliveryAddressError(`${label} must be text.`);
  }
  const text = value.trim().replace(/\s+/gu, " ");
  if (text.length > max || (required && text.length < min) ||
      /[\u0000-\u001F\u007F<>]/u.test(text)) {
    throw new DeliveryAddressError(`Enter a valid ${label.toLowerCase()} (${min}-${max} characters).`);
  }
  return text;
}

function normaliseAddress(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DeliveryAddressError("Enter a delivery address.");
  }
  const allowed = [
    "recipientName", "email", "phone", "addressLine1", "addressLine2",
    "city", "province"
  ];
  if (Object.keys(raw).some(key => !allowed.includes(key))) {
    throw new DeliveryAddressError("Unexpected delivery-address field.");
  }
  const a = {
    recipientName: clean(raw.recipientName, "Recipient name", 2, 50),
    email: clean(raw.email, "Email", 5, 50).toLowerCase(),
    phone: clean(raw.phone, "Telephone", 7, 20),
    addressLine1: clean(raw.addressLine1, "Address line 1", 3, 200),
    addressLine2: clean(raw.addressLine2 || "", "Address line 2", 0, 200, false),
    city: clean(raw.city, "City", 2, 50),
    province: clean(raw.province, "County, state or province", 2, 50)
  };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(a.email)) {
    throw new DeliveryAddressError("Enter a valid email address.");
  }
  if (!/^\+?[0-9 ()-]+$/u.test(a.phone) ||
      (a.phone.match(/\d/g) || []).length < 7 ||
      (a.phone.match(/\d/g) || []).length > 15) {
    throw new DeliveryAddressError("Enter a telephone number with 7 to 15 digits.");
  }
  return a;
}

function checkoutAccess(raw) {
  const checkoutId = raw?.checkoutId;
  const checkoutToken = raw?.checkoutToken;
  if (typeof checkoutId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutId) ||
      typeof checkoutToken !== "string" ||
      !/^[0-9a-f]{64}$/.test(checkoutToken)) {
    throw new DeliveryAddressError("Invalid checkout reference or access token.");
  }
  return {
    checkoutId: checkoutId.toLowerCase(),
    tokenHash: crypto.createHash("sha256").update(checkoutToken).digest("hex")
  };
}

function compactPostcode(value) {
  return String(value || "").replace(/\s+/g, "").toUpperCase();
}

function response(orderNumber, checkoutId, destination, createdAt, reused) {
  return {
    success: true,
    checkoutId,
    orderNumber,
    addressSaved: true,
    addressStatus: "collected_unverified",
    destination,
    savedAt: createdAt,
    reused,
    provisionalOnly: true,
    readyForPayment: false,
    paymentAllowed: false,
    dispatchAllowed: false,
    supplierOrderCreated: false,
    stripePaymentIntentCreated: false,
    message: "Delivery details saved privately for this fulfilment plan. No payment or CJ order was created."
  };
}

async function saveCJDeliveryAddress(body) {
  if (!writer) {
    throw new DeliveryAddressError(
      "Delivery-address storage is not configured. Check the encryption key and database settings.",
      503
    );
  }
  const { checkoutId, tokenHash } = checkoutAccess(body);
  const fields = normaliseAddress(body.address);

  // The checkout review authorises the destination and postcode.
  // The browser cannot change either without a new supplier freight quote.
  const result = await writer.query(`
    SELECT r.checkout_id, r.destination, r.postcode, r.expires_at,
           r.status AS review_status, r.tax_status, r.shipping_status,
           r.payment_allowed, r.final_customer_payable_pence,
           r.stripe_payment_intent_id, r.cj_order_id,
           p.order_number, p.status AS plan_status, p.payment_verified,
           p.dispatch_allowed, p.supplier_order_created,
           p.checkout_expires_at
    FROM yearbe_cj_public_checkout_reviews r
    JOIN yearbe_cj_fulfilment_plans p ON p.checkout_id = r.checkout_id
    WHERE r.checkout_id = $1 AND r.access_token_hash = $2
    LIMIT 1
  `, [checkoutId, tokenHash]);

  if (result.rowCount !== 1) {
    throw new DeliveryAddressError("Checkout fulfilment plan not found.", 404);
  }
  const r = result.rows[0];
  if (new Date(r.expires_at).getTime() <= Date.now() ||
      new Date(r.checkout_expires_at).getTime() <= Date.now() ||
      r.review_status !== "review_required" ||
      r.plan_status !== "blocked_pending_compliance" ||
      r.tax_status !== "unverified" || r.shipping_status !== "unverified" ||
      r.payment_allowed !== false || r.payment_verified !== false ||
      r.dispatch_allowed !== false || r.supplier_order_created !== false ||
      r.final_customer_payable_pence !== null ||
      r.stripe_payment_intent_id !== null || r.cj_order_id !== null) {
    throw new DeliveryAddressError(
      "Checkout review has expired or is not eligible for delivery details.", 409
    );
  }

  if (!/^[A-Z]{2}$/.test(r.destination)) {
    throw new DeliveryAddressError("Delivery country is invalid.", 409);
  }
  // The captured postcode is authoritative and cannot silently change.
  const shippingPostcode = r.postcode || "";
  if (r.destination === "GB" && !shippingPostcode.trim()) {
    throw new DeliveryAddressError("UK checkout requires a quoted postcode.", 409);
  }
  if (body.postcode !== undefined &&
      compactPostcode(body.postcode) !== compactPostcode(shippingPostcode)) {
    throw new DeliveryAddressError(
      "Delivery postcode differs from the quotation. Return to the product page and request a new quote.", 409
    );
  }
  if (body.destination !== undefined && body.destination !== r.destination) {
    throw new DeliveryAddressError(
      "Delivery country changed. Request a new product and freight quotation.", 409
    );
  }

  // Explicitly tie the encrypted contact details to the saved plan identity.
  const contact = {
    ...fields,
    countryCode: r.destination,
    postcode: shippingPostcode.trim().toUpperCase()
  };
  const plaintext = JSON.stringify(contact);
  const fingerprint = crypto.createHmac("sha256", fingerprintKey)
    .update(plaintext, "utf8").digest("hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
  cipher.setAAD(Buffer.from(checkoutId, "utf8"));
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"), cipher.final()
  ]);
  const tag = cipher.getAuthTag();

  // The database rechecks expiry/authentication within the INSERT itself,
  // so an expired quote cannot win a race after the SELECT above.
  const inserted = await writer.query(`
    INSERT INTO yearbe_cj_delivery_addresses (
      checkout_id, encrypted_address, encryption_iv,
      encryption_tag, address_fingerprint, country_code, expires_at
    )
    SELECT r.checkout_id, $3, $4, $5, $6, r.destination, r.expires_at
    FROM yearbe_cj_public_checkout_reviews r
    JOIN yearbe_cj_fulfilment_plans p ON p.checkout_id = r.checkout_id
    WHERE r.checkout_id = $1 AND r.access_token_hash = $2
      AND r.expires_at > NOW() AND p.checkout_expires_at > NOW()
      AND r.status = 'review_required'
      AND p.status = 'blocked_pending_compliance'
      AND r.payment_allowed = FALSE AND p.payment_verified = FALSE
      AND p.dispatch_allowed = FALSE AND p.supplier_order_created = FALSE
      AND r.final_customer_payable_pence IS NULL
      AND r.stripe_payment_intent_id IS NULL AND r.cj_order_id IS NULL
    ON CONFLICT (checkout_id) DO NOTHING
    RETURNING checkout_id, created_at
  `, [checkoutId, tokenHash, encrypted, iv, tag, fingerprint]);

  if (inserted.rowCount === 1) {
    return response(r.order_number, checkoutId, r.destination,
      inserted.rows[0].created_at, false);
  }

  const existing = await writer.query(`
    SELECT address_fingerprint, country_code, created_at
    FROM yearbe_cj_delivery_addresses WHERE checkout_id = $1
  `, [checkoutId]);
  if (existing.rowCount === 1 &&
      existing.rows[0].address_fingerprint.trim() === fingerprint &&
      existing.rows[0].country_code.trim() === r.destination) {
    return response(r.order_number, checkoutId, r.destination,
      existing.rows[0].created_at, true);
  }
  throw new DeliveryAddressError(
    "An address is already saved for this checkout. Start a new checkout review to change it.",
    409
  );
}

module.exports = { saveCJDeliveryAddress, DeliveryAddressError };
