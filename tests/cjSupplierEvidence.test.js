
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { assessCJSupplierEvidence } = require("../services/cjSupplierEvidence");

const valid = {
  sku: "CJYD370592001AZ",
  destinationRegion: "GB",
  shippingMethod: "CJPacket Ordinary"
};

test("known supplier correspondence is identified without approving checkout", () => {
  const result = assessCJSupplierEvidence(valid);
  assert.equal(result.supplierEvidenceFound, true);
  assert.equal(result.shipping.ddpClaimedByCJ, true);
  assert.equal(result.paymentAllowed, false);
  assert.equal(result.readyForPayment, false);
  assert.equal(result.importShippingVerified, false);
  assert.equal(result.supplierStockReserved, false);
});

test("quoted $9.31 is not treated as a final price", () => {
  const result = assessCJSupplierEvidence(valid);
  assert.equal(result.supplierQuote.combinedCentsReported, 931);
  assert.equal(result.supplierQuote.quantityCovered, null);
  assert.equal(result.supplierQuote.bindingForCheckout, false);
  assert.equal(result.finalCustomerPayablePence, null);
});

test("different SKU, shipping method, or Northern Ireland fails closed", () => {
  for (const update of [
    { sku: "DIFFERENT" },
    { destinationRegion: "NI" },
    { shippingMethod: "Other" }
  ]) {
    const result = assessCJSupplierEvidence({ ...valid, ...update });
    assert.equal(result.supplierEvidenceFound, false);
    assert.equal(result.paymentAllowed, false);
  }
});

test("supplier's HS code remains unverified", () => {
  const result = assessCJSupplierEvidence(valid);
  assert.equal(result.product.proposedHsCode, "6114300090");
  assert.equal(result.product.hsClassificationVerified, false);
});
