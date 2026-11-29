
"use strict";

// Manual supplier correspondence for ONE SKU only. Informational, read-only.
// This file does not establish legal VAT treatment, real-time availability,
// a binding shipping quote, customs clearance, or payment eligibility.

const SUPPORTED_SKU = "CJYD370592001AZ";
const SUPPORTED_REGION = "GB"; // Great Britain, NOT Northern Ireland.
const SUPPORTED_SHIPPING_METHOD = "CJPacket Ordinary";

function assessCJSupplierEvidence({ sku, destinationRegion, shippingMethod } = {}) {
  const matches =
    sku === SUPPORTED_SKU &&
    destinationRegion === SUPPORTED_REGION &&
    shippingMethod === SUPPORTED_SHIPPING_METHOD;

  const base = {
    status: "evidence_required",
    readOnly: true,
    previewOnly: true,
    readyForPayment: false,
    paymentAllowed: false,
    approvedForPayment: false,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false,
    supplierStockReserved: false,
    finalRetailTaxVerified: false,
    importShippingVerified: false,
    finalCustomerPayablePence: null
  };

  if (!matches) {
    return {
      ...base,
      supplierEvidenceFound: false,
      blockers: [
        "No reviewed CJ supplier correspondence covers this exact SKU, destination region and shipping method."
      ]
    };
  }

  return {
    ...base,
    supplierEvidenceFound: true,
    source: {
      provider: "CJdropshipping support",
      ticketNumber: "T202611251229309301",
      sourceType: "supplier_correspondence",
      legallyVerified: false
    },
    product: {
      sku: SUPPORTED_SKU,
      materialReported: "polyester",
      customsDescriptionReported: "Polyester scarf",
      countryOfOriginReported: "CN",
      dispatchCountryReported: "CN",
      proposedHsCode: "6114300090",
      hsClassificationVerified: false
    },
    shipping: {
      method: SUPPORTED_SHIPPING_METHOD,
      ddpClaimedByCJ: true,
      legalImporterOfRecord: null,
      importerOfRecordVerified: false,
      guaranteedNoCustomerCharges: false,
      supplierProcurementRequired: true,
      procurementAvailabilityConfirmed: false,
      procurementBusinessDaysEstimated: { min: 3, max: 4 },
      transitCalendarDaysEstimated: { min: 4, max: 9 },
      originAndFreightVerifiedForCheckout: false
    },
    supplierQuote: {
      currency: "USD",
      productCostCentsReported: 316,
      shippingCostCentsReported: 615,
      combinedCentsReported: 931,
      quantityCovered: null,
      bindingForCheckout: false,
      includesAllPossibleSurcharges: false
    },
    blockers: [
      "CJ did not identify the legal UK importer of record.",
      "CJ's USD 9.31 estimate has an unconfirmed quantity and is not a live basket quote.",
      "Supplier procurement and factory availability are not confirmed for this checkout.",
      "UK retail VAT registration and point-of-sale treatment are not configured or approved.",
      "The proposed HS code for a scarf needs independent tariff verification.",
      "Actual shipping route, final customer price and surcharges remain unverified.",
      "This supplier evidence cannot authorise Stripe payment or create CJ orders."
    ]
  };
}

module.exports = { assessCJSupplierEvidence };
