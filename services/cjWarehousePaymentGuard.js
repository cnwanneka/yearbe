

"use strict";

const { checkCJPaymentPreflight } = require("./cjPaymentPreflight");
const { prepareCJStripePayment } = require("./cjStripePaymentService");
const { checkCJWarehouseEligibility } = require("./cjWarehouseEligibility");
const { checkCJUKRetailTax } = require("./cjUKRetailTax");
const { checkCJImportShippingAssessment } = require("./cjImportShippingAssessment");
const { assessWarehouseOriginCheckout } = require("./cjWarehouseOriginCheckout");
const { CheckoutSessionError } = require("./cjCheckoutSessions");

// Development-only integration: all checks remain READ-ONLY.
// Never calls Stripe's API, writes payment records, reserves CJ inventory,
// or places CJ orders. This is NOT a live payment authorisation.

function requirePreviewMode() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")
  ) {
    throw new CheckoutSessionError("CJ payment checks are unavailable", 503);
  }
}

function requireMatchingCheckout(body, base) {
  if (
    !body ||
    typeof body.checkoutId !== "string" ||
    !Number.isSafeInteger(body.checkoutRevision) ||
    body.checkoutRevision < 1 ||
    !base ||
    base.success !== true ||
    base.checkoutId !== body.checkoutId ||
    base.checkoutRevision !== body.checkoutRevision ||
    base.previewOnly !== true ||
    base.paymentAllowed !== false ||
    base.readyForPayment !== false ||
    base.stripePaymentIntentCreated !== false ||
    base.supplierOrderCreated !== false ||
    !Array.isArray(base.blockers)
  ) {
    throw new CheckoutSessionError(
      "Checkout revision or payment guard response is invalid. Check session status.",
      409
    );
  }
}

function unavailableEvidence() {
  return {
    status: "unavailable",
    checkedAt: null,
    warehouseStockCandidate: false,
    commonWarehouseCountries: [],
    inventoryReserved: false,
    approvedForPayment: false
  };
}

function unavailableWarehouseOriginCheckout() {
  return {
    status: "evidence_required",
    previewOnly: true,
    eligibleForFurtherReview: false,
    paymentAllowed: false,
    reasons: [
      {
        code: "SERVER_ORIGIN_PRICING_FREIGHT_EVIDENCE_REQUIRED",
        message: "Server-verified per-item dispatch origin, goods value, destination region and matching freight evidence are not yet available."
      }
    ]
  };
}

// Only an authenticated BACKEND service may supply this optional evidence.
// NEVER read evidence or flags from the browser's request body. The warehouse
// service currently guarantees stock candidates, NOT confirmed dispatch origin.
// Until that service returns verifiedOriginCheckoutEvidence, this remains
// 'evidence_required', with payments hard-blocked.
//
// Future warehouse-service contract (from verified DB/CJ and quote sources):
// live.verifiedOriginCheckoutEvidence = {
//   checkoutId, checkoutRevision, checkedAt: live.checkedAt,
//   destinationRegion: 'GB' | 'NI' | 'INTERNATIONAL',
//   addressVerifiedByServer: true, pricingVerifiedByServer: true,
//   dispatchAndFreightVerifiedByServer: true,
//   orderDiscountPence: <integer>,
//   items: [{variantId, quantity, unitGoodsValuePence, lineDiscountPence,
//            dispatchCountryCode, dispatchOriginConfirmed,
//            freshStockConfirmed, freightConfirmed,
//            freightOriginCountryCode}]
// }
function assessServerVerifiedWarehouseOrigin(live, base) {
  const evidence = live.verifiedOriginCheckoutEvidence;
  if (
    !evidence || typeof evidence !== "object" ||
    evidence.checkoutId !== base.checkoutId ||
    evidence.checkoutRevision !== base.checkoutRevision ||
    evidence.checkedAt !== live.checkedAt ||
    evidence.addressVerifiedByServer !== true ||
    evidence.pricingVerifiedByServer !== true ||
    evidence.dispatchAndFreightVerifiedByServer !== true ||
    !Array.isArray(evidence.items) ||
    evidence.items.length !== live.items.length ||
    !Number.isSafeInteger(evidence.orderDiscountPence) ||
    evidence.orderDiscountPence < 0
  ) {
    return unavailableWarehouseOriginCheckout();
  }

  // Ensure the evidence covers EXACTLY the warehouse-checked basket, with no
  // omitted, duplicated, extra, or altered quantity/variant rows.
  const warehouseLines = new Map();
  for (const item of live.items) {
    if (warehouseLines.has(item.variantId)) return unavailableWarehouseOriginCheckout();
    warehouseLines.set(item.variantId, item.quantity);
  }
  const seen = new Set();
  for (const item of evidence.items) {
    if (
      !item || !Number.isSafeInteger(item.variantId) ||
      !Number.isSafeInteger(item.quantity) ||
      seen.has(item.variantId) ||
      warehouseLines.get(item.variantId) !== item.quantity
    ) {
      return unavailableWarehouseOriginCheckout();
    }
    seen.add(item.variantId);
  }

  const assessed = assessWarehouseOriginCheckout({
    destinationRegion: evidence.destinationRegion,
    orderDiscountPence: evidence.orderDiscountPence,
    items: evidence.items
  });

  return {
    ...assessed,
    status: "screened",
    // Never promote a policy screen to payment authority.
    previewOnly: true,
    paymentAllowed: false
  };
}

async function obtainFreshEvidence(body, base) {
  // The warehouse service holds the checkout lock only for short DB reads,
  // calls CJ outside a transaction, then locks and rechecks the revision.
  // It does not trust or reuse a prior browser inventory check.
  try {
    const live = await checkCJWarehouseEligibility({
      checkoutId: body.checkoutId,
      checkoutToken: body.checkoutToken,
      checkoutRevision: base.checkoutRevision
    });

    if (
      live.success !== true ||
      live.mode !== "cj_warehouse_stock_check" ||
      live.checkoutId !== base.checkoutId ||
      live.checkoutRevision !== base.checkoutRevision ||
      live.previewOnly !== true ||
      live.readyForPayment !== false ||
      live.paymentAllowed !== false ||
      live.inventoryReserved !== false ||
      live.stripePaymentIntentCreated !== false ||
      live.supplierOrderCreated !== false ||
      !Number.isFinite(Date.parse(live.checkedAt)) ||
      typeof live.warehouseStockCandidate !== "boolean" ||
      !Array.isArray(live.commonWarehouseCountries) ||
      !Array.isArray(live.items) ||
      live.items.length === 0 ||
      !live.items.every(item =>
        Number.isSafeInteger(item.variantId) &&
        Number.isSafeInteger(item.quantity) &&
        item.quantity > 0 &&
        typeof item.warehouseStockCandidate === "boolean"
      )
    ) {
      return {
        warehouseEligibility: unavailableEvidence(),
        warehouseOriginCheckout: unavailableWarehouseOriginCheckout()
      };
    }

    const candidate =
      live.warehouseStockCandidate === true &&
      live.commonWarehouseCountries.length > 0 &&
      live.items.every(item => item.warehouseStockCandidate === true);

    return {
      warehouseEligibility: {
        status: "checked",
        checkedAt: live.checkedAt,
        warehouseStockCandidate: candidate,
        commonWarehouseCountries: candidate
          ? [...new Set(live.commonWarehouseCountries)]
          : [],
        inventoryReserved: false,
        approvedForPayment: false
      },
      warehouseOriginCheckout: candidate
        ? assessServerVerifiedWarehouseOrigin(live, base)
        : unavailableWarehouseOriginCheckout()
    };
  } catch (error) {
    // Fail closed on CJ errors, expired sessions and changed revisions.
    // Do not expose supplier credentials or raw CJ API error details.
    console.warn("CJ payment warehouse verification unavailable:", error.message);
    return {
      warehouseEligibility: unavailableEvidence(),
      warehouseOriginCheckout: unavailableWarehouseOriginCheckout()
    };
  }
}

// A failed or incomplete tax check can NEVER promote payment readiness.
function unavailableTaxAssessment() {
  return {
    status: "unavailable",
    territory: "unconfirmed",
    merchantVatRegistration: "not_confirmed",
    ukVATAtCheckoutPence: null,
    importVATPence: null,
    customsDutyPence: null,
    finalCustomerPayablePence: null,
    finalRetailTaxVerified: false,
    approvedForPayment: false
  };
}

async function obtainUKTaxAssessment(body, base) {
  try {
    const assessment = await checkCJUKRetailTax({
      checkoutId: body.checkoutId,
      checkoutToken: body.checkoutToken,
      checkoutRevision: base.checkoutRevision
    });
    if (
      assessment.success !== true ||
      assessment.mode !== "cj_uk_retail_tax_preview" ||
      assessment.status !== "unverified" ||
      assessment.checkoutId !== base.checkoutId ||
      assessment.checkoutRevision !== base.checkoutRevision ||
      assessment.trustedQuotedTotalPence !==
        (base.validatedSubtotalPence ?? base.trustedAmountPence) ||
      assessment.quoteCurrency !== "GBP" ||
      assessment.previewOnly !== true ||
      assessment.paymentAllowed !== false ||
      assessment.finalRetailTaxVerified !== false ||
      assessment.approvedForPayment !== false ||
      assessment.readyForPayment !== false ||
      assessment.stripePaymentIntentCreated !== false ||
      assessment.supplierOrderCreated !== false ||
      !Array.isArray(assessment.blockers)
    ) {
      return unavailableTaxAssessment();
    }
    return {
      status: "unverified",
      territory: assessment.territory,
      merchantVatRegistration: assessment.merchantVatRegistration,
      ukVATAtCheckoutPence: null,
      importVATPence: null,
      customsDutyPence: null,
      finalCustomerPayablePence: null,
      finalRetailTaxVerified: false,
      approvedForPayment: false,
      blockers: assessment.blockers
    };
  } catch (error) {
    console.warn("CJ UK tax review unavailable:", error.message);
    return unavailableTaxAssessment();
  }
}

// Missing import/shipping evidence must never be treated as clearance.
function unavailableImportShippingAssessment() {
  return {
    status: "unavailable",
    importShippingVerified: false,
    thresholdBand: "unknown",
    dispatchCountryCode: null,
    importerOfRecord: "unconfirmed",
    deliveryTerms: "unconfirmed",
    borderChargesPayer: "unconfirmed",
    approvedForPayment: false
  };
}

async function obtainImportShippingAssessment(body, base) {
  try {
    const report = await checkCJImportShippingAssessment({
      checkoutId: body.checkoutId,
      checkoutToken: body.checkoutToken,
      checkoutRevision: base.checkoutRevision
    });

    if (
      report.success !== true ||
      report.mode !== "cj_uk_import_shipping_preview" ||
      report.status !== "evidence_required" ||
      report.readOnly !== true ||
      report.checkoutId !== base.checkoutId ||
      report.checkoutRevision !== base.checkoutRevision ||
      report.trustedQuotedTotalPence !==
        (base.validatedSubtotalPence ?? base.trustedAmountPence) ||
      report.quoteCurrency !== "GBP" ||
      report.previewOnly !== true ||
      report.paymentAllowed !== false ||
      report.readyForPayment !== false ||
      report.importShippingVerified !== false ||
      report.approvedForPayment !== false ||
      report.inventoryReserved !== false ||
      report.stripePaymentIntentCreated !== false ||
      report.supplierOrderCreated !== false ||
      report.intrinsicGoodsValuePence !== null ||
      report.thresholdBand !== "unknown" ||
      !Array.isArray(report.blockers)
    ) {
      return unavailableImportShippingAssessment();
    }

    // Return only evidence status, never unverified amounts as money due.
    return {
      status: "evidence_required",
      importShippingVerified: false,
      thresholdBand: "unknown",
      dispatchCountryCode: null,
      importerOfRecord: "unconfirmed",
      deliveryTerms: "unconfirmed",
      borderChargesPayer: "unconfirmed",
      approvedForPayment: false,
      blockers: report.blockers
    };
  } catch (error) {
    console.warn("CJ import/shipping review unavailable:", error.message);
    return unavailableImportShippingAssessment();
  }
}

async function integrateWarehouseCheck(body, baseOperation) {
  requirePreviewMode();

  // Authenticate and inspect the trusted checkout using the EXISTING
  // backend guard. Never rely on browser-supplied amounts or stock flags.
  const base = await baseOperation(body || {});
  requireMatchingCheckout(body, base);

  const warehouseCheck = await obtainFreshEvidence(body, base);
  const { warehouseEligibility, warehouseOriginCheckout } = warehouseCheck;
  const ukRetailTax = await obtainUKTaxAssessment(body, base);
  const importShippingAssessment = await obtainImportShippingAssessment(body, base);
  const blockers = [...base.blockers];

  if (warehouseEligibility.status !== "checked") {
    blockers.push(
      "Live CJ warehouse availability could not be verified for this checkout revision."
    );
  } else if (!warehouseEligibility.warehouseStockCandidate) {
    blockers.push(
      "No eligible CJ warehouse has confirmed stock for every basket item. Factory stock does not qualify."
    );
  } else {
    blockers.push(
      "Warehouse stock is only a live candidate; allocation, shipping origin and reservation remain unverified."
    );
  }

  if (warehouseOriginCheckout.status !== "screened") {
    blockers.push(
      "Warehouse-origin checkout policy was not evaluated: verified per-item dispatch origin, goods value and freight evidence are missing."
    );
  } else if (!warehouseOriginCheckout.eligibleForFurtherReview) {
    blockers.push(
      "Warehouse-origin checkout policy needs review before this basket can proceed."
    );
  }
  if (Array.isArray(warehouseOriginCheckout.reasons)) {
    blockers.push(...warehouseOriginCheckout.reasons.map(reason => reason.message));
  }

  if (ukRetailTax.status === "unavailable") {
    blockers.push("UK retail-tax assessment was unavailable; final taxes are not verified.");
  } else {
    blockers.push("UK VAT/import treatment requires review; the final customer payable total is not verified.");
    blockers.push(...ukRetailTax.blockers);
  }
  if (importShippingAssessment.status === "unavailable") {
    blockers.push(
      "UK import and shipping responsibility could not be checked; checkout remains blocked."
    );
  } else {
    blockers.push(
      "Intrinsic consignment value, dispatch origin, importer and delivery terms remain unverified."
    );
  }
  blockers.push(
    "Retail taxes remain unverified and CJ Stripe payments and supplier orders are disabled."
  );

  return {
    ...base,
    warehouseEligibility,
    warehouseOriginCheckout,
    ukRetailTax,
    importShippingAssessment,
    blockers: [...new Set(blockers)],
    // Hardcoded safety guarantees: these must NOT depend on CJ responses.
    readyForPayment: false,
    paymentAllowed: false,
    previewOnly: true,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false
  };
}

async function checkCJPaymentReadinessWithWarehouse(body) {
  return integrateWarehouseCheck(body, checkCJPaymentPreflight);
}

async function prepareCJStripePaymentWithWarehouse(body) {
  return integrateWarehouseCheck(body, prepareCJStripePayment);
}

module.exports = {
  checkCJPaymentReadinessWithWarehouse,
  prepareCJStripePaymentWithWarehouse
};
