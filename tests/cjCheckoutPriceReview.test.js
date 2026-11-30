
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  path.join(__dirname, "../services/cjCheckoutPriceReview.js"),
  "utf8"
);

function fixture(options = {}) {
  const calls = [];
  const row = {
    checkout_id: "valid-checkout-id",
    revision: 1,
    status: "preview_validated",
    not_expired: true,
    preview_only: true,
    payment_allowed: false,
    currency: "GBP",
    amount_pence: 1951,
    expires_at: new Date(Date.now() + 600000).toISOString(),
    checkout_request: {
      destination: "GB",
      postcode: "SL1 1AA",
      items: [{
        variantId: 6,
        quantity: 2,
        shippingMethod: "CJPacket Ordinary"
      }]
    },
    validation_snapshot: {
      success: true,
      validated: true,
      previewOnly: true,
      paymentAllowed: false,
      quoteStatus: "provisional",
      currency: "GBP",
      destination: "GB",
      totalGBP: "19.51",
      finalCustomerPayablePence: null,
      items: [{
        variantId: 6,
        quantity: 2,
        origin: "CN",
        destination: "GB",
        shippingMethod: "CJPacket Ordinary",
        totalGBP: "19.51",
        paymentAllowed: false,
        inventoryReserved: false,
        quoteStatus: "provisional",
        fulfilmentMode: "factory_procurement_preview",
        requiresProcurement: true
      }]
    }
  };

  if (options.change) options.change(row);

  class CheckoutSessionError extends Error {
    constructor(message, status = 400) {
      super(message);
      this.status = status;
    }
  }

  const dependencies = {
    "../database/db": {
      async query(sql, params) {
        calls.push({ sql, params });
        return options.missing
          ? { rowCount: 0, rows: [] }
          : { rowCount: 1, rows: [row] };
      }
    },
    "./cjCheckoutSessions": {
      getCheckoutAccess(body) {
        calls.push({ access: body });
        return {
          checkoutId: "valid-checkout-id",
          tokenHash: "test-hash"
        };
      },
      CheckoutSessionError
    }
  };

  const module = { exports: {} };
  const factory = vm.runInNewContext(
    `(function(require, module, exports, process) {${source}\n})`,
    { Number, Date, String, Array, Object, Set, Map, Error }
  );

  factory(
    name => {
      if (!Object.prototype.hasOwnProperty.call(dependencies, name)) {
        throw new Error(`Unexpected require: ${name}`);
      }
      return dependencies[name];
    },
    module,
    module.exports,
    {
      env: {
        NODE_ENV: options.nodeEnv || "development",
        YEARBE_CATALOGUE_PREVIEW: options.preview ?? "1",
        STRIPE_SECRET_KEY: options.stripeKey ?? "sk_test_mock"
      }
    }
  );

  return {
    calls,
    row,
    run: (revision = 1) =>
      module.exports.checkCJCheckoutPriceReview({
        checkoutId: "valid-checkout-id",
        checkoutToken: "not-real-token",
        checkoutRevision: revision
      })
  };
}

function assertNoWrites(calls) {
  const sql = calls
    .filter(c => c.sql)
    .map(c => c.sql.trim());

  assert.equal(sql.length, 1);
  assert.match(sql[0], /^SELECT\b/i);
  assert.doesNotMatch(sql[0], /\bFOR UPDATE\b/i);
}

test("reports verified provisional total without inventing retail goods or delivery", async () => {
  const f = fixture();
  const value = await f.run();

  assert.equal(value.trustedQuotedTotalPence, 1951);
  assert.equal(value.lines[0].quotedLineTotalPence, 1951);
  assert.equal(value.lines[0].requiresProcurement, true);
  assert.equal(value.customerRetailGoodsTotalPence, null);
  assert.equal(value.customerRetailDeliveryTotalPence, null);
  assert.equal(value.consignmentIntrinsicGoodsValuePence, null);
  assert.equal(value.finalRetailTaxPence, null);
  assert.equal(value.finalCustomerPayablePence, null);
  assert.equal(value.paymentAllowed, false);
  assert.equal(value.stripePaymentIntentCreated, false);
  assert.equal(value.supplierOrderCreated, false);
  assert.equal(value.retailGoodsAndDeliveryAllocationVerified, false);

  assertNoWrites(f.calls);
});

test("rejects an expired checkout", async () => {
  const f = fixture({
    change: row => { row.not_expired = false; }
  });

  await assert.rejects(f.run(), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("rejects a stale checkout revision", async () => {
  const f = fixture();

  await assert.rejects(f.run(2), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("rejects a checkout that is no longer preview validated", async () => {
  const f = fixture({
    change: row => { row.status = "revalidation_required"; }
  });

  await assert.rejects(f.run(), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("rejects a forged payable flag on the stored checkout", async () => {
  const f = fixture({
    change: row => { row.payment_allowed = true; }
  });

  await assert.rejects(f.run(), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("rejects a final payable amount on the provisional snapshot", async () => {
  const f = fixture({
    change: row => {
      row.validation_snapshot.finalCustomerPayablePence = 1951;
    }
  });

  await assert.rejects(f.run(), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("rejects checkout total differing from snapshot total", async () => {
  const f = fixture({
    change: row => { row.amount_pence = 2000; }
  });

  await assert.rejects(f.run(), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("rejects mismatch between summed line amounts and stored total", async () => {
  const f = fixture({
    change: row => {
      row.validation_snapshot.items[0].totalGBP = "19.50";
    }
  });

  await assert.rejects(f.run(), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("rejects an altered selected shipping method", async () => {
  const f = fixture({
    change: row => {
      row.validation_snapshot.items[0].shippingMethod = "Wrong";
    }
  });

  await assert.rejects(f.run(), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("rejects duplicate stored lines", async () => {
  const f = fixture({
    change: row => {
      row.checkout_request.items.push({
        ...row.checkout_request.items[0]
      });
      row.validation_snapshot.items.push({
        ...row.validation_snapshot.items[0]
      });
    }
  });

  await assert.rejects(f.run(), e => e.status === 409);
  assertNoWrites(f.calls);
});

test("requires a valid checkout revision before database access", async () => {
  const f = fixture();

  await assert.rejects(f.run(0), e => e.status === 400);
  assert.equal(f.calls.some(c => c.sql), false);
});

test("does not run outside preview mode", async () => {
  const f = fixture({ nodeEnv: "production" });

  await assert.rejects(f.run(), e => e.status === 503);
  assert.equal(f.calls.length, 0);
});

test("rejects non-test Stripe configuration", async () => {
  const f = fixture({ stripeKey: "sk_live_mock" });

  await assert.rejects(f.run(), e => e.status === 503);
  assert.equal(f.calls.length, 0);
});

test("requires a matching authenticated checkout record", async () => {
  const f = fixture({ missing: true });

  await assert.rejects(f.run(), e => e.status === 404);
  assertNoWrites(f.calls);
});

test("warehouse-origin quote can be reviewed without certifying actual dispatch", async () => {
  const f = fixture({
    change: row => {
      const item = row.validation_snapshot.items[0];
      item.origin = "GB";
      item.fulfilmentMode = "warehouse_candidate";
      item.requiresProcurement = false;
    }
  });

  const result = await f.run();

  assert.equal(
    result.lines[0].fulfilmentMode,
    "warehouse_candidate"
  );
  assert.equal(result.consignmentIntrinsicGoodsValuePence, null);
  assert.equal(result.finalCustomerPayablePence, null);

  assertNoWrites(f.calls);
});
