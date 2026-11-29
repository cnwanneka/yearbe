
"use strict";

const pool = require("../database/db");
const { listStoredImportEvidence } = require("./cjImportEvidence");
const { assessCJSupplierEvidence } = require("./cjSupplierEvidence");
const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

// Authenticated, READ-ONLY review of UK import and delivery responsibilities.
// Supplier correspondence is informational and applies only to an exact SKU,
// delivery territory and selected shipping method. Nothing here can enable
// Stripe, reserve CJ stock, calculate tax, or create a CJ supplier order.

const UK_GOODS_THRESHOLD_GBP = 135;
const GUIDANCE = Object.freeze([
  "https://www.gov.uk/guidance/charging-vat-on-goods-sold-direct-to-customers-in-the-uk",
  "https://www.gov.uk/guidance/vat-and-overseas-goods-sold-directly-to-customers-in-the-uk",
  "https://www.gov.uk/goods-sent-from-abroad/tax-and-duty",
  "https://www.gov.uk/guidance/prepare-to-work-out-the-customs-value-of-your-imported-goods"
]);

function requireLocalPreview() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")
  ) {
    throw new CheckoutSessionError(
      "UK import and shipping review is unavailable outside local test mode",
      503
    );
  }
}

function territoryFromCheckout(request) {
  if (request?.destination !== "GB") return "unsupported";

  const compact = typeof request.postcode === "string"
    ? request.postcode.trim().toUpperCase().replace(/\s+/g, "")
    : "";

  // A postcode shape is not proof of a deliverable address.
  if (!/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(compact)) {
    return "unconfirmed";
  }

  if (/^(JE|GY|IM)/.test(compact)) return "unsupported";

  return compact.startsWith("BT")
    ? "northern_ireland"
    : "great_britain";
}

function snapshotPence(snapshot) {
  const total = snapshot?.totalGBP;

  if (
    typeof total !== "string" ||
    !/^(0|[1-9]\d*)\.\d{2}$/.test(total)
  ) {
    return null;
  }

  const amount = Number(total.replace(".", ""));

  return Number.isSafeInteger(amount) ? amount : null;
}

// Look up SKU from the server's own catalogue, never from checkout JSON.
// If any catalogue identity is missing, no correspondence is matched.
async function readVerifiedCatalogueSkus(client, items) {
  const ids = items.map(item => item?.variantId);

  if (
    ids.some(id => !Number.isSafeInteger(id) || id < 1) ||
    ids.length === 0
  ) {
    return new Map();
  }

  const distinctIds = [...new Set(ids)];

  const result = await client.query(`
    SELECT v.id, v.sku
    FROM cj_variants v
    JOIN cj_products p ON p.id = v.product_id
    WHERE v.id = ANY($1::integer[])
      AND p.status = 'draft'
  `, [distinctIds]);

  if (result.rowCount !== distinctIds.length) {
    return new Map();
  }

  const skus = new Map();

  for (const row of result.rows) {
    const id = Number(row.id);

    if (
      !Number.isSafeInteger(id) ||
      !distinctIds.includes(id) ||
      skus.has(id) ||
      typeof row.sku !== "string" ||
      !row.sku.trim()
    ) {
      return new Map();
    }

    skus.set(id, row.sku.trim());
  }

  return skus.size === distinctIds.length
    ? skus
    : new Map();
}

function supplierCorrespondenceForItems(
  items,
  territory,
  catalogueSkus
) {
  const destinationRegion = territory === "great_britain"
    ? "GB"
    : territory === "northern_ireland"
      ? "NI"
      : null;

  const matches = [];

  for (const [index, item] of items.entries()) {
    const sku = catalogueSkus.get(item?.variantId);

    const shippingMethod = typeof item?.shippingMethod === "string"
      ? item.shippingMethod.trim()
      : "";

    if (!sku || !destinationRegion || !shippingMethod) {
      continue;
    }

    const evidence = assessCJSupplierEvidence({
      sku,
      destinationRegion,
      shippingMethod
    });

    if (evidence.supplierEvidenceFound !== true) {
      continue;
    }

    matches.push({
      checkoutLineNumber: index + 1,
      variantId: item.variantId,
      sku,
      requestedQuantity: item.quantity,
      shippingMethodSelected: shippingMethod,
      evidenceStatus: "supplier_claim_only",
      source: evidence.source,
      product: evidence.product,
      shipping: evidence.shipping,
      supplierQuote: evidence.supplierQuote,
      approvedForPayment: false
    });
  }

  return matches;
}

function describeImportAndShipping(
  checkout,
  evidenceRows = [],
  catalogueSkus = new Map()
) {
  const request = checkout.checkout_request;
  const snapshot = checkout.validation_snapshot;
  const items = request?.items;

  if (
    !request ||
    !Array.isArray(items) ||
    items.length === 0
  ) {
    throw new CheckoutSessionError(
      "Stored checkout items are unavailable",
      409
    );
  }

  let itemQuantity = 0;
  const methods = new Set();

  for (const item of items) {
    if (
      !Number.isSafeInteger(item?.quantity) ||
      item.quantity < 1 ||
      item.quantity > 20
    ) {
      throw new CheckoutSessionError(
        "Stored checkout quantity is invalid",
        409
      );
    }

    itemQuantity += item.quantity;

    if (
      !Number.isSafeInteger(itemQuantity) ||
      itemQuantity > 200
    ) {
      throw new CheckoutSessionError(
        "Stored checkout quantity exceeds review limit",
        409
      );
    }

    if (
      typeof item.shippingMethod === "string" &&
      item.shippingMethod.trim()
    ) {
      methods.add(
        item.shippingMethod.trim().slice(0, 100)
      );
    }
  }

  const territory = territoryFromCheckout(request);

  const procurementReported =
    Array.isArray(snapshot?.items) &&
    snapshot.items.some(
      item => item?.requiresProcurement === true
    );

  const supplierCorrespondence =
    supplierCorrespondenceForItems(
      items,
      territory,
      catalogueSkus
    );

  const blockers = [
    "The intrinsic selling value of goods in each actual consignment is not established. The quoted total includes delivery and is not a £135-threshold valuation.",

    "The number of parcels and grouping of items into actual consignments are not confirmed.",

    "The actual physical dispatch origin and allocated fulfilment warehouse have not been verified for this order.",

    "The legal importer of record and final-order liability for import fees are not identified.",

    "Final-order DDP terms, customs handling and carrier responsibilities remain unverified, even where CJ identifies a DDP channel.",

    "Commodity/HS classification and customs country of origin are not independently verified for this consignment.",

    "Selecting a shipping method does not prove customs clearance or the final delivery price.",

    "Final import VAT, any customs duty, handling fees and the customer-payable total remain unverified.",

    "Supplier correspondence is not a live CJ quote or verified shipping allocation and cannot remove payment blockers."
  ];

  if (supplierCorrespondence.length > 0) {
    blockers.push(
      "CJ's correspondence identifies CJPacket Ordinary as DDP for the matched scarf SKU, but did not name the legal importer of record."
    );

    blockers.push(
      "CJ's USD 9.31 estimate has an unconfirmed quantity and is not a binding quote for this basket."
    );

    blockers.push(
      "Factory procurement is subject to supplier availability and quality inspection; estimated processing time is not a stock commitment."
    );

    blockers.push(
      "The HS code provided by CJ is unverified and must not be used as an approved customs classification."
    );
  }

  if (territory === "great_britain") {
    blockers.push(
      "For Great Britain, the applicable VAT/import process depends on the goods' location at sale and the actual consignment value; confirm these before sale."
    );
  } else if (territory === "northern_ireland") {
    blockers.push(
      "Northern Ireland's import and VAT treatment differs from Great Britain; a separate assessment is required."
    );
  } else {
    blockers.push(
      "The stored delivery destination is not verified for a Great Britain or Northern Ireland import assessment."
    );
  }

  if (procurementReported) {
    blockers.push(
      "Supplier procurement was reported; it does not establish an allocated dispatch warehouse or available stock."
    );
  }

  blockers.push(
    "Yearbe's VAT registration status and point-of-sale VAT obligations require review before live UK checkout."
  );

  blockers.push(
    "CJ payments, tax collection, stock reservations and supplier orders are disabled."
  );

  return {
    success: true,
    mode: "cj_uk_import_shipping_preview",
    status: "evidence_required",
    readOnly: true,

    checkoutId: checkout.checkout_id,
    checkoutRevision: checkout.revision,
    checkedAt: new Date().toISOString(),

    quoteCurrency: "GBP",
    trustedQuotedTotalPence: checkout.amount_pence,
    quotedTotalIncludesDelivery: true,

    destinationCountryCode: request.destination,
    deliveryTerritory: territory,

    checkoutItemLines: items.length,
    checkoutItemQuantity: itemQuantity,
    selectedShippingMethods: [...methods],
    shippingMethodsConfirmed: false,

    supplierProcurementReported: procurementReported,

    recordedEvidenceCount: evidenceRows.length,
    evidenceVerificationStatus: "unverified",
    recordedEvidence: evidenceRows,

    supplierCorrespondenceStatus:
      supplierCorrespondence.length > 0
        ? "supplier_claim_only"
        : "no_matching_supplier_correspondence",

    supplierCorrespondenceMatchCount:
      supplierCorrespondence.length,

    supplierCorrespondence,

    actualConsignmentCount: null,
    intrinsicGoodsValuePence: null,
    consignmentValueThresholdGBP: UK_GOODS_THRESHOLD_GBP,
    thresholdBand: "unknown",

    dispatchCountryCode: null,
    allocatedWarehouseCountryCode: null,
    warehouseAllocationConfirmed: false,
    customsCountryOfOriginCode: null,

    importerOfRecord: "unconfirmed",
    deliveryTerms: "unconfirmed",
    borderChargesPayer: "unconfirmed",
    commodityHSCode: null,

    importVATPence: null,
    customsDutyPence: null,
    courierHandlingFeesPence: null,
    finalCustomerPayablePence: null,

    importShippingVerified: false,
    finalRetailTaxVerified: false,
    approvedForPayment: false,
    inventoryReserved: false,

    previewOnly: true,
    paymentAllowed: false,
    readyForPayment: false,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false,

    blockers,
    guidance: [...GUIDANCE]
  };
}

async function checkCJImportShippingAssessment(body = {}) {
  requireLocalPreview();

  const { checkoutId, tokenHash } = getCheckoutAccess(body);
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
      snapshotPence(
        checkout.validation_snapshot
      ) !== checkout.amount_pence
    ) {
      throw new CheckoutSessionError(
        "Checkout requires a fresh valid supplier quote before import review",
        409
      );
    }

    const evidenceRows = await listStoredImportEvidence(
      client,
      checkout.checkout_id,
      checkout.revision
    );

    const items = checkout.checkout_request?.items;

    const catalogueSkus = Array.isArray(items)
      ? await readVerifiedCatalogueSkus(client, items)
      : new Map();

    const assessment = describeImportAndShipping(
      checkout,
      evidenceRows,
      catalogueSkus
    );

    await client.query("COMMIT");
    transactionOpen = false;

    return assessment;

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
  checkCJImportShippingAssessment
};
