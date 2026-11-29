
"use strict";

const pool = require("../database/db");
const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

// Authenticated, read-only UK tax assessment for development only.
// This is NOT a VAT calculator or a legal conclusion. A supplier's DDP
// shipping claim does not settle Yearbe's retail VAT obligations.
// Never creates a Stripe PaymentIntent, collects tax or places a CJ order.

const GUIDANCE = Object.freeze([
  "https://www.gov.uk/guidance/vat-and-overseas-goods-sold-directly-to-customers-in-the-uk",
  "https://www.gov.uk/guidance/charging-vat-on-goods-sold-direct-to-customers-in-the-uk",
  "https://www.gov.uk/guidance/vat-imports-acquisitions-and-purchases-from-abroad",
  "https://www.gov.uk/register-for-vat"
]);

function requireLocalPreview() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")
  ) {
    throw new CheckoutSessionError(
      "UK tax preview is unavailable outside local test mode", 503
    );
  }
}

function ukTerritory(destination, postcode) {
  if (destination !== "GB") return "unsupported";
  if (typeof postcode !== "string") return "unconfirmed";

  const compact = postcode.trim().toUpperCase().replace(/\s+/g, "");

  // A syntactically plausible postcode is NOT an address validation.
  if (!/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(compact)) {
    return "unconfirmed";
  }

  if (/^(JE|GY|IM)/.test(compact)) return "unsupported";

  return compact.startsWith("BT")
    ? "northern_ireland"
    : "great_britain";
}

function amountPenceFromSnapshot(snapshot) {
  const value = snapshot?.totalGBP;

  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d*)\.\d{2}$/.test(value)
  ) {
    return null;
  }

  const pence = Number(value.replace(".", ""));

  return Number.isSafeInteger(pence) && pence > 0
    ? pence
    : null;
}

function registrationState() {
  // Environment configuration is an owner declaration,
  // not independent HMRC verification.

  if (process.env.YEARBE_UK_VAT_REGISTERED === "false") {
    return "not_registered_owner_declared";
  }

  if (process.env.YEARBE_UK_VAT_REGISTERED === "true") {
    return "registered_unverified";
  }

  return "not_confirmed";
}

function describeTax(checkout) {
  const request = checkout.checkout_request;
  const snapshot = checkout.validation_snapshot;

  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    !Array.isArray(request.items) ||
    request.items.length === 0
  ) {
    throw new CheckoutSessionError(
      "Stored checkout details are unavailable",
      409
    );
  }

  const territory = ukTerritory(
    request.destination,
    request.postcode
  );

  const merchantVatRegistration = registrationState();

  const supplierProcurementReported =
    Array.isArray(snapshot?.items) &&
    snapshot.items.some(
      item => item?.requiresProcurement === true
    );

  // Neither selected shipping origin nor reported stock is evidence
  // of the physical location of the goods at the time of sale.
  const blockers = [];

  if (
    merchantVatRegistration === "not_registered_owner_declared"
  ) {
    blockers.push(
      "Yearbe is owner-declared not VAT registered. Do not charge VAT or issue a VAT invoice without establishing the correct registration and accounting position."
    );

  } else if (
    merchantVatRegistration === "registered_unverified"
  ) {
    blockers.push(
      "YEARBE_UK_VAT_REGISTERED is set to true, but Yearbe's VAT registration and effective date have not been independently confirmed."
    );

  } else {
    blockers.push(
      "Yearbe's UK VAT registration status has not been confirmed."
    );
  }

  if (territory === "great_britain") {
    blockers.push(
      "If goods are outside the UK at the time of a direct consumer sale and imported in consignments valued at £135 or less, UK point-of-sale VAT rules generally apply; confirm Yearbe's registration and accounting duties before selling."
    );

    blockers.push(
      "If goods are already in Great Britain at sale, domestic UK VAT rules apply. Do not apply the £135 low-value import treatment to that sale."
    );

    blockers.push(
      "For imports above £135, normal import VAT and customs rules generally apply; verify the actual consignment and contractual import terms."
    );

  } else if (territory === "northern_ireland") {
    blockers.push(
      "Northern Ireland has distinct rules for goods arriving from outside the UK or EU; a separate VAT/import assessment is required."
    );

  } else if (territory === "unsupported") {
    blockers.push(
      "Destination is outside this UK retail-tax preview's scope. No UK tax conclusion is available."
    );

  } else {
    blockers.push(
      "Great Britain versus Northern Ireland is not reliably established by the stored postcode."
    );
  }

  if (supplierProcurementReported) {
    blockers.push(
      "Supplier procurement is indicated, but the goods' location at sale and actual dispatch country are not verified."
    );
  }

  blockers.push(
    "The £135 test concerns the intrinsic goods value of each actual imported consignment, not a basket total that includes separately stated delivery. Consignment grouping and goods-only selling values are unverified."
  );

  blockers.push(
    "CJ's reported DDP service and prepaid border charges do not establish Yearbe's retail sales VAT treatment or rule out order-specific charges."
  );

  blockers.push(
    "The buyer's VAT status, product VAT rates, invoice treatment, importer of record, customs duties and actual shipping charges have not been approved."
  );

  blockers.push(
    "Final VAT, any import charges and the customer-payable total have not been independently verified. CJ Stripe payments and supplier orders remain disabled."
  );

  return {
    // Preserve the existing payment-guard response contract.
    status: "unverified",

    checkoutId: checkout.checkout_id,
    checkoutRevision: checkout.revision,
    checkedAt: new Date().toISOString(),

    destination: request.destination || null,
    territory,

    merchantVatRegistration,
    supplierProcurementReported,

    // These values must come from separate verified evidence.
    goodsLocationAtSale: "unverified",
    customerVatStatus: "unverified",
    actualConsignmentGrouping: "unverified",
    thresholdBand: "unknown",
    taxTreatmentDecision: "requires_review",
    vatRegistrationVerified: false,

    quoteCurrency: checkout.currency,
    trustedQuotedTotalPence: checkout.amount_pence,
    quotedTotalIncludesDelivery: true,
    quotedTotalFinalTaxVerified: false,

    consignmentIntrinsicValuePence: null,

    ukVATAtCheckoutPence: null,
    importVATPence: null,
    customsDutyPence: null,
    courierChargesPence: null,

    finalCustomerPayablePence: null,
    finalRetailTaxVerified: false,
    approvedForPayment: false,
    inventoryReserved: false,

    previewOnly: true,
    paymentAllowed: false,

    blockers,
    guidance: [...GUIDANCE]
  };
}

async function checkCJUKRetailTax(body = {}) {
  requireLocalPreview();

  const { checkoutId, tokenHash } = getCheckoutAccess(body);
  const revision = body.checkoutRevision;

  if (!Number.isSafeInteger(revision) || revision < 1) {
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
      SELECT checkout_id, revision, status, preview_only,
             payment_allowed, currency, amount_pence,
             checkout_request, validation_snapshot,
             (expires_at > NOW()) AS not_expired
      FROM yearbe_cj_checkout_sessions
      WHERE checkout_id = $1 AND access_token_hash = $2
      FOR UPDATE
    `, [checkoutId, tokenHash]);

    if (result.rowCount !== 1) {
      throw new CheckoutSessionError(
        "Checkout session not found",
        404
      );
    }

    const checkout = result.rows[0];

    if (
      checkout.revision !== revision ||
      checkout.status !== "preview_validated" ||
      checkout.not_expired !== true ||
      checkout.preview_only !== true ||
      checkout.payment_allowed !== false ||
      checkout.currency !== "GBP" ||
      !Number.isSafeInteger(checkout.amount_pence) ||
      checkout.amount_pence <= 0 ||
      checkout.validation_snapshot?.success !== true ||
      checkout.validation_snapshot?.validated !== true ||
      amountPenceFromSnapshot(
        checkout.validation_snapshot
      ) !== checkout.amount_pence
    ) {
      throw new CheckoutSessionError(
        "Checkout requires a fresh valid supplier quote before UK tax review",
        409
      );
    }

    const assessment = describeTax(checkout);

    await client.query("COMMIT");
    transactionOpen = false;

    return {
      success: true,
      mode: "cj_uk_retail_tax_preview",

      ...assessment,

      // Hardcoded safeguards.
      readOnly: true,
      readyForPayment: false,
      stripePaymentIntentCreated: false,
      supplierOrderCreated: false
    };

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

module.exports = {
  checkCJUKRetailTax
};
