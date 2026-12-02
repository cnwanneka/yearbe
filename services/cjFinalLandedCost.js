
"use strict";

// Evidence-gated landed-cost calculator.
// Does NOT automatically approve payments.

const MAX_GOODS_PENCE = 13500;
const STANDARD_VAT_BPS = 2000;

function integer(value) {
  return Number.isSafeInteger(value) &&
    value >= 0 &&
    value < 2147483647;
}

function calculateCJLandedCost({ checkout, evidence } = {}) {
  const blockers = [];

  const e = evidence && typeof evidence === "object" &&
    !Array.isArray(evidence) ? evidence : {};

  const c = checkout && typeof checkout === "object" &&
    !Array.isArray(checkout) ? checkout : {};

  if (c.destination !== "GB" ||
      e.customerTerritory !== "great_britain") {
    blockers.push(
      "Only Great Britain consumer orders are supported by this decision path."
    );
  }

  if (e.goodsLocationAtSale !== "outside_uk" ||
      e.actualDispatchCountryVerified !== true) {
    blockers.push(
      "The location of the goods at sale and dispatch country need independent evidence."
    );
  }

  if (e.singleConsignmentVerified !== true ||
      e.customerIsConsumerVerified !== true) {
    blockers.push(
      "Actual consignment grouping and B2C status must be verified."
    );
  }

  if (e.yearbeVatRegistrationVerified !== true) {
    blockers.push(
      "Yearbe's relevant UK VAT registration and accounting position is not verified."
    );
  }

  if (e.standardRatedGoodsVerified !== true ||
      e.productClassificationVerified !== true) {
    blockers.push(
      "Product classification and the applicable retail VAT rate are not verified."
    );
  }

  if (e.shippingSeparatelyIdentifiedOnInvoice !== true) {
    blockers.push(
      "Delivery has not been separately identified for the intrinsic-value test."
    );
  }

  if (e.shippingMethodConfirmed !== true ||
      e.stockAndOriginConfirmed !== true) {
    blockers.push(
      "Dispatch stock, route, origin and final supplier freight terms are unconfirmed."
    );
  }

  if (e.ddpOrImporterLiabilityConfirmed !== true ||
      e.customerHasNoBorderChargesConfirmed !== true) {
    blockers.push(
      "Importer-of-record, border costs and delivery-charge liability remain unconfirmed."
    );
  }

  if (e.finalMarginReviewed !== true) {
    blockers.push(
      "The final retail price and margin have not been reviewed."
    );
  }

  const requiredReferences = [
    "vatEvidenceRef",
    "productRateEvidenceRef",
    "consignmentEvidenceRef",
    "supplierShippingEvidenceRef",
    "importTermsEvidenceRef"
  ];

  for (const name of requiredReferences) {
    if (typeof e[name] !== "string" ||
        e[name].trim().length < 5) {
      blockers.push(
        `Missing documented review reference: ${name}.`
      );
    }
  }

  const goods = e.goodsRetailExVatPence;
  const shipping = e.shippingRetailExVatPence;
  const border = e.customerBorderChargesPence;

  if (!integer(goods) || goods === 0 ||
      !integer(shipping) || !integer(border)) {
    blockers.push(
      "An itemised GBP retail goods price, delivery price and known customer border charges are required."
    );
  } else {
    if (goods > MAX_GOODS_PENCE) {
      blockers.push(
        "Goods intrinsic value exceeds GBP 135: use a separate import-duty/VAT decision."
      );
    }

    if (border !== 0) {
      blockers.push(
        "This path supports only verified zero customer border charges."
      );
    }
  }

  // For this restricted standard-rated goods scenario,
  // required delivery normally follows the VAT liability of the goods.
  // Do not infer retail goods value from CJ supplier postage.
  const vat = blockers.length === 0
    ? Math.round(
        (goods + shipping) * STANDARD_VAT_BPS / 10000
      )
    : null;

  const total = vat === null
    ? null
    : goods + shipping + vat + border;

  if (total !== null &&
      (!integer(total) || total === 0)) {
    blockers.push(
      "Invalid or overflowing calculated final amount."
    );
  }

  if (total !== null &&
      integer(c.estimatedTotalPence) &&
      total < c.estimatedTotalPence) {
    blockers.push(
      "Final total is lower than the existing supplier-derived estimate; margin needs reapproval."
    );
  }

  const approved = blockers.length === 0;

  return {
    decision: approved
      ? "calculated_needs_independent_release"
      : "evidence_required",

    destination: c.destination || null,

    taxScheme: approved
      ? "GB_LOW_VALUE_DIRECT_B2C_STANDARD_RATE_REVIEWED"
      : null,

    goodsIntrinsicValuePence: approved ? goods : null,
    separatelyChargedDeliveryPence: approved ? shipping : null,
    retailVatPence: approved ? vat : null,
    customerBorderChargesPence: approved ? border : null,
    finalCustomerPayablePence: approved ? total : null,

    // Calculation alone never authorises money collection.
    paymentAllowed: false,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false,

    blockers
  };
}

module.exports = { calculateCJLandedCost };
