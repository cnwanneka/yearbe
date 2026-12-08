"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { combinedBasketPreview } = require("../services/cjCombinedBasketPreview");

function fixture() {
  const now = new Date().toISOString();
  const row = id => ({
    id, cj_variant_id: "VID-" + id, cost_gbp: "10.00",
    usd_to_gbp_rate: "0.77",
    warehouse_inventory: [{
      countryCode: "CN", verifiedWarehouse: 2,
      cjInventory: 0, factoryInventory: 100, totalInventory: 100
    }],
    stock_checked_at: now, cost_gbp_updated_at: now,
    variant_availability_state: "found",
    variant_availability_checked_at: now,
    status: "draft", availability_state: "found",
    availability_checked_at: now, variants_synced_at: now,
    inventory_synced_at: now
  });
  const calls = [];
  const dbPool = {
    query: async (sql, params) => {
      calls.push({ type: "database", params });
      return { rows: [row(1), row(2)] };
    }
  };
  const requester = async (endpoint, method, payload) => {
    calls.push({ type: "CJ", endpoint, method, payload });
    return [{ logisticName: "CJPacket Ordinary", totalPostageFee: 10,
      logisticAging: "4-9" }];
  };
  const input = {
    items: [
      { variantId: 1, quantity: 1, shippingMethod: "CJPacket Ordinary" },
      { variantId: 2, quantity: 1, shippingMethod: "CJPacket Ordinary" }
    ],
    destination: "GB", postcode: "SL1 1AA",
    dbPool, requester
  };
  return { input, calls };
}

test("one supplier request includes both variants and never approves payment", async () => {
  const { input, calls } = fixture();
  const result = await combinedBasketPreview(input);
  const cj = calls.filter(c => c.type === "CJ");
  assert.equal(cj.length, 1);
  assert.deepEqual(cj[0].payload.products, [
    { vid: "VID-1", quantity: 1 },
    { vid: "VID-2", quantity: 1 }
  ]);
  assert.equal(result.estimatedTotalGBP, "43.03");
  assert.equal(result.combinedFreightVerified, false);
  assert.equal(result.parcelConsolidationConfirmed, false);
  assert.equal(result.paymentAllowed, false);
  assert.equal(result.finalCustomerPayablePence, null);
  assert.equal(result.supplierOrderCreated, false);
});

test("mixed shipping methods are rejected before any supplier call", async () => {
  const { input, calls } = fixture();
  input.items[1].shippingMethod = "Some Other Route";
  await assert.rejects(combinedBasketPreview(input), /same shipping method|sharing a shipping method/);
  assert.equal(calls.length, 0);
});

test("missing combined freight fee cannot be priced at zero", async () => {
  const { input } = fixture();
  input.requester = async () => [
    { logisticName: "CJPacket Ordinary", logisticPrice: null }
  ];
  await assert.rejects(combinedBasketPreview(input), /no valid fee/);
});

test("unavailable full-basket method cannot be silently substituted", async () => {
  const { input } = fixture();
  input.requester = async () => [
    { logisticName: "Other Service", totalPostageFee: 1 }
  ];
  await assert.rejects(combinedBasketPreview(input), /shipping method unavailable/);
});

test("small USD to GBP reference-rate differences do not block a combined quote", async () => {
  const { input } = fixture();
  input.dbPool.query = async () => {
    const now = new Date().toISOString();
    const base = id => ({
      id, cj_variant_id: "VID-" + id, cost_gbp: "10.00",
      usd_to_gbp_rate: id === 1 ? "0.76937" : "0.76938",
      warehouse_inventory: [{ countryCode: "CN", verifiedWarehouse: 2,
        cjInventory: 0, factoryInventory: 100, totalInventory: 100 }],
      stock_checked_at: now, cost_gbp_updated_at: now,
      variant_availability_state: "found",
      variant_availability_checked_at: now,
      status: "draft", availability_state: "found",
      availability_checked_at: now, variants_synced_at: now,
      inventory_synced_at: now
    });
    return { rows: [base(1), base(2)] };
  };
  const result = await combinedBasketPreview(input);
  assert.equal(result.previewOnly, true);
  assert.equal(result.paymentAllowed, false);
});

test("CJ freight response wrapped in a data array is accepted", async () => {
  const { input } = fixture();
  input.requester = async () => ({
    code: 200, result: true,
    data: [{ logisticName: "CJPacket Ordinary", totalPostageFee: 10 }]
  });
  const result = await combinedBasketPreview(input);
  assert.equal(result.estimatedTotalGBP, "43.03");
  assert.equal(result.paymentAllowed, false);
  assert.equal(result.combinedFreightVerified, false);
});

test("PostgreSQL NUMERIC USD/GBP rates with trailing zeros are accepted", async () => {
  const { input } = fixture();
  const now = new Date().toISOString();
  input.dbPool.query = async () => ({
    rows: [1, 2].map(id => ({
      id, cj_variant_id: "VID-" + id, cost_gbp: "10.00",
      usd_to_gbp_rate: id === 1 ? "0.76938000" : "0.76937000",
      warehouse_inventory: [{
        countryCode: "CN", verifiedWarehouse: 2,
        cjInventory: 0, factoryInventory: 100, totalInventory: 100
      }],
      stock_checked_at: now, cost_gbp_updated_at: now,
      variant_availability_state: "found",
      variant_availability_checked_at: now,
      status: "draft", availability_state: "found",
      availability_checked_at: now, variants_synced_at: now,
      inventory_synced_at: now
    }))
  });
  const result = await combinedBasketPreview(input);
  assert.equal(result.paymentAllowed, false);
  assert.equal(result.combinedFreightVerified, false);
  assert.match(result.estimatedTotalGBP, /^\d+\.\d{2}$/);
});
