
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const code = fs.readFileSync(
  path.join(__dirname, "../services/validateCJCheckout.js"),
  "utf8"
);

function fixture(options = {}) {
  const calls = [];
  const now = Date.now();

  const variant = {
    id: 6,
    cj_variant_id: "VID-6",
    cj_product_id: "PID-1",
    sku: "CJYD370592001AZ",
    name: "Scarf",
    supplier_price_usd: "3.16",
    stock_checked_at: new Date(now - 60000).toISOString(),
    cost_gbp_updated_at: new Date(now - 60000).toISOString(),
    variants_synced_at: new Date(now - 120000).toISOString(),
    ...options.variant
  };

  const inventories = options.inventories || [{
    countryCode: "CN",
    cjInventory: 0,
    factoryInventory: 7645,
    totalInventory: 7645,
    verifiedWarehouse: 2,
    stock: [{ inventory: 0, factoryInventory: 7645 }]
  }];

  const isWarehouse = options.quoteMode === "warehouse_candidate";

  const quote = {
    sku: variant.sku,
    quantity: 2,
    origin: "CN",
    destination: "GB",
    currency: "GBP",
    shippingMethod: "CJPacket Ordinary",
    transitTime: "4-9",
    sellingPriceGBP: "19.51",
    fulfilmentMode: isWarehouse
      ? "warehouse_candidate"
      : "factory_procurement_preview",
    requiresProcurement: !isWarehouse,
    warehouseStockCandidate: isWarehouse,
    factoryStockCandidate: !isWarehouse,
    quoteStatus: "provisional",
    readOnly: true,
    previewOnly: true,
    readyForPayment: false,
    paymentAllowed: false,
    inventoryReserved: false,
    supplierAvailabilityConfirmed: false,
    dispatchOriginConfirmed: false,
    shippingAndImportFeesVerified: false,
    finalRetailTaxVerified: false,
    finalCustomerPayablePence: null,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false,
    ...options.quote
  };

  const dbClient = {
    async query(sql, args) {
      calls.push({ type: "db", sql, args });

      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: options.busy !== true }] };
      }

      if (sql.includes("pg_advisory_unlock")) {
        if (options.unlockFails) {
          throw new Error("Disconnected");
        }
        return { rows: [{ unlocked: true }] };
      }

      if (sql.includes("FROM cj_variants")) {
        return { rows: [variant] };
      }

      throw new Error("Unexpected query: " + sql);
    },

    release(destroy) {
      calls.push({ type: "release", destroy: !!destroy });
    }
  };

  const deps = {
    "../database/db": {
      async connect() {
        calls.push({ type: "connect" });
        return dbClient;
      }
    },

    "./cjApi": {
      async cjRequest(endpoint) {
        calls.push({ type: "cj", endpoint });

        if (endpoint.startsWith("/product/query?pid=")) {
          return {
            pid: variant.cj_product_id,
            variants: [{
              vid: variant.cj_variant_id,
              variantSellPrice: options.livePrice ?? "3.16"
            }]
          };
        }

        if (endpoint.startsWith("/product/stock/getInventoryByPid?pid=")) {
          return {
            variantInventories: [{
              vid: variant.cj_variant_id,
              inventory: inventories
            }]
          };
        }

        throw new Error("Unexpected API call: " + endpoint);
      }
    },

    "./cjPricing": {
      async getProductQuote(args) {
        calls.push({ type: "quote", args });
        return quote;
      }
    }
  };

  const module = { exports: {} };

  const factory = vm.runInNewContext(
    `(function(require, module, exports) { ${code}\n})`,
    {
      Date,
      Number,
      String,
      Set,
      Array,
      Math,
      Error,
      console,
      encodeURIComponent,

      // Simulated timers avoid real CJ API pauses in unit tests.
      setTimeout: callback => {
        callback();
        return 1;
      }
    }
  );

  factory(
    name => {
      if (!Object.prototype.hasOwnProperty.call(deps, name)) {
        throw new Error(`Unexpected require ${name}`);
      }
      return deps[name];
    },
    module,
    module.exports
  );

  const body = {
    destination: "GB",
    postcode: "SL1 1AA",
    items: [{
      variantId: 6,
      quantity: 2,
      shippingMethod: "CJPacket Ordinary"
    }],
    ...options.body
  };

  return {
    calls,
    body,
    run: () => module.exports.validateCJCheckout(body)
  };
}

function assertCleanUnlock(calls) {
  assert.ok(
    calls.some(c =>
      c.type === "db" &&
      c.sql.includes("pg_advisory_unlock")
    ),
    "expected explicit unlock"
  );

  assert.deepEqual(
    calls
      .filter(c => c.type === "release")
      .map(c => c.destroy),
    [false]
  );
}

test("factory-stock preview validates but cannot authorise a payment", async () => {
  const f = fixture();
  const result = await f.run();

  assert.equal(result.validated, true);
  assert.equal(result.totalGBP, "19.51");
  assert.equal(result.items[0].stockSource, "factory");
  assert.equal(result.items[0].inventoryVerified, false);
  assert.equal(result.items[0].requiresProcurement, true);
  assert.equal(
    result.items[0].fulfilmentMode,
    "factory_procurement_preview"
  );
  assert.equal(result.paymentAllowed, false);
  assert.equal(result.readyForPayment, false);
  assert.equal(result.finalCustomerPayablePence, null);
  assert.equal(result.inventoryReserved, false);
  assert.equal(result.supplierOrderCreated, false);
  assert.ok(result.warnings.length > 0);

  assertCleanUnlock(f.calls);
});

test("live verified warehouse stock agrees with warehouse-only quote", async () => {
  const f = fixture({
    inventories: [{
      countryCode: "CN",
      verifiedWarehouse: 1,
      cjInventory: 12,
      factoryInventory: 0,
      stock: [{ inventory: 8 }]
    }],
    quoteMode: "warehouse_candidate"
  });

  const result = await f.run();

  assert.equal(result.items[0].stockSource, "cj_warehouse");
  assert.equal(result.requiresProcurement, false);
  assert.equal(result.paymentAllowed, false);

  assertCleanUnlock(f.calls);
});

test("disagreement between live factory stock and stored quote fails closed", async () => {
  const f = fixture({ quoteMode: "warehouse_candidate" });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assertCleanUnlock(f.calls);
});

test("a quote that claims payments are allowed is rejected", async () => {
  const f = fixture({
    quote: { paymentAllowed: true }
  });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assertCleanUnlock(f.calls);
});

test("a quote with a different SKU is rejected", async () => {
  const f = fixture({
    quote: { sku: "WRONG-SKU" }
  });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assertCleanUnlock(f.calls);
});

test("a quote with a different shipping method is rejected", async () => {
  const f = fixture({
    quote: { shippingMethod: "Different Method" }
  });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assertCleanUnlock(f.calls);
});

test("a quote missing proof it is provisional is rejected", async () => {
  const f = fixture({
    quote: { quoteStatus: undefined }
  });

  await assert.rejects(
    f.run(),
    error => error.status === 409
  );

  assertCleanUnlock(f.calls);
});

test("a quote with an invalid decimal selling price is rejected", async () => {
  const f = fixture({
    quote: { sellingPriceGBP: "19.519" }
  });

  await assert.rejects(
    f.run(),
    /Invalid|Refresh inventory/
  );

  assertCleanUnlock(f.calls);
});

test("live supplier-price changes invalidate basket", async () => {
  const f = fixture({
    livePrice: "4.16"
  });

  await assert.rejects(
    f.run(),
    /Supplier price has changed/
  );

  assert.equal(
    f.calls.filter(c => c.type === "quote").length,
    0
  );

  assertCleanUnlock(f.calls);
});

test("stale inventory prevents CJ API requests", async () => {
  const f = fixture({
    variant: {
      stock_checked_at:
        new Date(Date.now() - 25 * 3600000).toISOString()
    }
  });

  await assert.rejects(
    f.run(),
    /Inventory needs refreshing/
  );

  assert.equal(
    f.calls.filter(c => c.type === "cj").length,
    0
  );

  assertCleanUnlock(f.calls);
});

test("unverified warehouse flag cannot turn non-factory stock into warehouse stock", async () => {
  const f = fixture({
    inventories: [{
      countryCode: "CN",
      verifiedWarehouse: 2,
      cjInventory: 200,
      factoryInventory: 0,
      totalInventory: 200
    }]
  });

  await assert.rejects(
    f.run(),
    /Insufficient eligible warehouse or factory stock/
  );

  assertCleanUnlock(f.calls);
});

test("an insufficient sub-warehouse count does not qualify warehouse stock", async () => {
  const f = fixture({
    inventories: [{
      countryCode: "CN",
      verifiedWarehouse: 1,
      cjInventory: 50,
      factoryInventory: 0,
      stock: [{ inventory: 1 }]
    }]
  });

  await assert.rejects(
    f.run(),
    /Insufficient eligible warehouse or factory stock/
  );

  assertCleanUnlock(f.calls);
});

test("duplicate variants are rejected before connecting to DB", async () => {
  const line = {
    variantId: 6,
    quantity: 2,
    shippingMethod: "CJPacket Ordinary"
  };

  const f = fixture({
    body: {
      items: [line, { ...line }]
    }
  });

  await assert.rejects(
    f.run(),
    error => error.status === 400
  );

  assert.equal(f.calls.length, 0);
});

test("busy advisory lock fails without attempting unlock", async () => {
  const f = fixture({
    busy: true
  });

  await assert.rejects(
    f.run(),
    error => error.status === 503
  );

  assert.ok(
    !f.calls.some(c =>
      c.type === "db" &&
      c.sql.includes("pg_advisory_unlock")
    )
  );

  assert.deepEqual(
    f.calls
      .filter(c => c.type === "release")
      .map(c => c.destroy),
    [false]
  );
});

test("failed advisory unlock destroys pooled connection", async () => {
  const f = fixture({
    unlockFails: true
  });

  const result = await f.run();

  assert.equal(result.paymentAllowed, false);

  assert.deepEqual(
    f.calls
      .filter(c => c.type === "release")
      .map(c => c.destroy),
    [true]
  );
});
