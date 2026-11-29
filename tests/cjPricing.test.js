
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  path.join(__dirname, "../services/cjPricing.js"), "utf8"
);

function setup(options = {}) {
  const calls = [];
  const row = {
    cj_variant_id: "CJ-VID-6",
    sku: "CJYD370592001AZ",
    cost_gbp: "2.50",
    usd_to_gbp_rate: "0.80",
    warehouse_inventory: [{
      countryCode: "CN",
      cjInventory: 0,
      factoryInventory: 7645,
      totalInventory: 7645,
      verifiedWarehouse: "1"
    }],
    stock_checked_at: new Date(Date.now() - 1000).toISOString(),
    cost_gbp_updated_at: new Date(Date.now() - 1000).toISOString(),
    name: "Scarf",
    ...(options.row || {})
  };
  const freight = options.freight ?? {
    code: 200,
    result: true,
    data: [{
      logisticName: "CJPacket Ordinary",
      logisticPrice: 6.15,
      logisticAging: "4-9"
    }]
  };
  const deps = {
    "../database/db": {
      query: async (sql, args) => {
        calls.push({ kind: "db", sql, args });
        return { rows: options.notFound ? [] : [row] };
      }
    },
    "./cjApi": {
      cjRequest: async (endpoint, method, body) => {
        calls.push({ kind: "cj", endpoint, method, body });
        return freight;
      }
    }
  };
  const module = { exports: {} };
  const factory = vm.runInNewContext(
    `(function(require, module, exports) { ${source}\n})`,
    { Date, Number, String, Array, Set, Map, Math, Error }
  );
  factory(name => {
    if (!Object.prototype.hasOwnProperty.call(deps, name)) {
      throw Error(`Unexpected dependency ${name}`);
    }
    return deps[name];
  }, module, module.exports);
  const quote = args => module.exports.getProductQuote({
    sku: "CJYD370592001AZ",
    variantId: 6,
    origin: "CN",
    destination: "GB",
    quantity: 2,
    preferredMethod: "CJPacket Ordinary",
    ...args
  });
  return { quote, calls, row };
}

test("factory stock produces provisional quote without enabling checkout", async () => {
  const f = setup();
  const r = await f.quote();
  assert.equal(r.fulfilmentMode, "factory_procurement_preview");
  assert.equal(r.requiresProcurement, true);
  assert.equal(r.factoryStockCandidate, true);
  assert.equal(r.warehouseStockCandidate, false);
  assert.equal(r.shippingMethod, "CJPacket Ordinary");
  assert.equal(r.shippingCostGBP, "4.92");
  assert.equal(r.shippingChargeBasis, "logisticPrice");
  assert.equal(r.paymentAllowed, false);
  assert.equal(r.readyForPayment, false);
  assert.equal(r.finalCustomerPayablePence, null);
  assert.equal(r.supplierOrderCreated, false);
  assert.equal(f.calls.filter(c => c.kind === "cj").length, 1);
});

test("verified warehouse stock is only a stock candidate", async () => {
  const r = await setup({ row: {
    warehouse_inventory: [{
      countryCode: "CN", cjInventory: 12,
      factoryInventory: 0, verifiedWarehouse: 1,
      stock: [{ inventory: 8 }]
    }]
  }, freight: [{ logisticName: "CJPacket Ordinary", totalPostageFee: 5 }]
  }).quote();
  assert.equal(r.fulfilmentMode, "warehouse_candidate");
  assert.equal(r.shippingChargeBasis, "totalPostageFee");
  assert.equal(r.paymentAllowed, false);
  assert.equal(r.requiresProcurement, false);
});

test("totalInventory is never mistaken for warehouse availability", async () => {
  const f = setup({ row: { warehouse_inventory: [
    { countryCode: "CN", totalInventory: 7645, cjInventory: 0, factoryInventory: 0 }
  ] } });
  await assert.rejects(f.quote(), /No qualifying warehouse or factory stock/);
  assert.equal(f.calls.filter(c => c.kind === "cj").length, 0);
});

test("factory stock does not authorise claims from a different origin", async () => {
  await assert.rejects(setup().quote({ origin: "GB" }),
    /No qualifying warehouse or factory stock/);
});

test("stale inventory fails before CJ freight request", async () => {
  const f = setup({ row: { stock_checked_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }});
  await assert.rejects(f.quote(), /Inventory needs refreshing/);
  assert.equal(f.calls.filter(c => c.kind === "cj").length, 0);
});

test("stale supplier GBP conversion fails", async () => {
  const f = setup({ row: { cost_gbp_updated_at: new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString() }});
  await assert.rejects(f.quote(), /GBP costs need refreshing/);
});

test("CJ failure response is never priced", async () => {
  await assert.rejects(setup({ freight: {code: 1600100, result: false, data: []} }).quote(),
    /CJ freight quotation unavailable/);
});

test("a requested unavailable shipping method is rejected", async () => {
  await assert.rejects(setup().quote({ preferredMethod: "Not available" }),
    /Requested shipping method unavailable/);
});

test("invalid quantity is rejected before database query", async () => {
  const f = setup();
  await assert.rejects(f.quote({ quantity: 21 }), /Quantity must be between 1 and 20/);
  assert.equal(f.calls.length, 0);
});

test("when method unspecified, choose least expensive valid option", async () => {
  const f = setup({ freight: { data: [
    { logisticName: "Expensive", totalPostageFee: 9 },
    { logisticName: "Economy", totalPostageFee: 4 }
  ]}});
  const r = await f.quote({preferredMethod: ""});
  assert.equal(r.shippingMethod, "Economy");
  assert.equal(r.shippingCostGBP, "3.20");
});

test("null freight fees do not become zero-cost delivery", async () => {
  const f = setup({freight: [{logisticName: "CJPacket Ordinary", logisticPrice: null}]});
  await assert.rejects(f.quote(), /No shipping options available/);
});
