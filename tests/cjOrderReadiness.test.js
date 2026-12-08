"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { inspectOrderReadiness } = require("../services/cjOrderReadiness");

function record(warehouseUnits) {
  const now = new Date().toISOString();
  return {
    id: 3, sku: "CJ-SKU-3", cj_variant_id: "CJ-VID-3",
    status: "draft", availability_state: "found",
    variant_availability_state: "found",
    availability_checked_at: now, variants_synced_at: now,
    inventory_synced_at: now, variant_availability_checked_at: now,
    stock_checked_at: now, cost_gbp_updated_at: now,
    cost_gbp: "10.00", usd_to_gbp_rate: "0.76938000",
    warehouse_inventory: [
      { countryCode: "CN", verifiedWarehouse: 2, cjInventory: warehouseUnits,
        factoryInventory: 40000 }
    ]
  };
}
function inputs(row) {
  return {
    items: [{ variantId: 3, quantity: 1 }],
    destination: "GB", postcode: "SL1 1AA",
    dbPool: { query: async () => ({ rows: [row] }) }
  };
}
test("factory-only supplier stock blocks order release", async () => {
  const result = await inspectOrderReadiness(inputs(record(0)));
  assert.equal(result.orderPlacementEnabled, false);
  assert.equal(result.paymentAllowed, false);
  assert.equal(result.finalCustomerPayablePence, null);
  assert.equal(result.supplierOrderCreated, false);
  assert.ok(result.lines[0].blockers.includes("VERIFIED_CJ_WAREHOUSE_STOCK_NOT_CONFIRMED"));
});
test("even verified inventory does not remove legal and fulfilment release blockers", async () => {
  const row = record(20);
  row.warehouse_inventory[0].verifiedWarehouse = 1;
  const result = await inspectOrderReadiness(inputs(row));
  assert.deepEqual(result.lines[0].blockers, []);
  assert.equal(result.orderPlacementEnabled, false);
  assert.ok(result.releaseBlockers.includes("UK_VAT_ACCOUNTING_AND_FINAL_TAX_NOT_APPROVED"));
});
test("Northern Ireland checkout is not silently treated as Great Britain", async () => {
  const args = inputs(record(10));
  args.postcode = "BT1 1AA";
  await assert.rejects(inspectOrderReadiness(args), /Great Britain postcode/);
});
