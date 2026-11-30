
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

function fixture(change = () => {}, env = {}) {
  const calls = [];
  const row = {
    checkout_id: "checkout-test-id",
    revision: 1,
    status: "preview_validated",
    not_expired: true,
    preview_only: true,
    payment_allowed: false,
    currency: "GBP",
    amount_pence: 1948,
    expires_at: new Date(Date.now() + 600000).toISOString(),
    checkout_request: {
      destination: "GB",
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
      currency: "GBP",
      quoteStatus: "provisional",
      totalGBP: "19.48",
      destination: "GB",
      finalCustomerPayablePence: null,
      items: [{
        variantId: 6,
        quantity: 2,
        origin: "CN",
        destination: "GB",
        shippingMethod: "CJPacket Ordinary",
        totalGBP: "19.48",
        fulfilmentMode: "factory_procurement_preview",
        requiresProcurement: true,
        inventoryReserved: false,
        paymentAllowed: false,
        quoteStatus: "provisional"
      }]
    }
  };

  change(row);

  class CheckoutSessionError extends Error {
    constructor(message, status = 400) {
      super(message);
      this.status = status;
    }
  }

  const deps = {
    "../database/db": {
      async query(sql, params) {
        calls.push({ sql, params });
        return { rowCount: 1, rows: [row] };
      }
    },
    "./cjCheckoutSessions": {
      getCheckoutAccess(body) {
        if (body.checkoutToken !== "test-token") {
          throw new CheckoutSessionError("Bad token", 401);
        }
        return { checkoutId: body.checkoutId, tokenHash: "hashed" };
      },
      CheckoutSessionError
    }
  };

  const module = { exports: {} };
  const factory = vm.runInNewContext(
    `(function(require, module, exports, process) { ${source}\n })`,
    { Number, String, Array, Object, Set, Map, Date, Error }
  );

  factory(
    name => {
      if (!(name in deps)) throw new Error(`Unexpected import: ${name}`);
      return deps[name];
    },
    module,
    module.exports,
    { env: {
      NODE_ENV: env.NODE_ENV || "development",
      YEARBE_CATALOGUE_PREVIEW: env.YEARBE_CATALOGUE_PREVIEW ?? "1",
      STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY || "sk_test_mock"
    } }
  );

  return {
    calls,
    run: () => module.exports.checkCJCheckoutPriceReview({
      checkoutId: "checkout-test-id",
      checkoutToken: "test-token",
      checkoutRevision: 1
    })
  };
}

test("Option A includes delivery without adding another charge", async () => {
  const f = fixture();
  const report = await f.run();

  assert.equal(report.priceDisplayPolicy, "delivery_included");
  assert.equal(report.deliveryIncludedInDisplayedPrice, true);
  assert.equal(report.provisionalDeliveredTotalPence, 1948);
  assert.equal(report.additionalDeliveryChargePence, 0);
  assert.equal(report.lines[0].provisionalDeliveredLinePricePence, 1948);
  assert.equal(report.lines[0].additionalDeliveryChargePence, 0);
  assert.equal(report.lines[0].requiresProcurement, true);
  assert.equal(report.trustedQuotedTotalPence, 1948);
  assert.equal(report.paymentAllowed, false);
  assert.equal(report.readyForPayment, false);
  assert.equal(report.stripePaymentIntentCreated, false);
  assert.equal(report.supplierOrderCreated, false);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].sql.trim(), /^SELECT\b/i);
  assert.doesNotMatch(
    f.calls[0].sql,
    /\b(FOR UPDATE|INSERT|UPDATE|DELETE)\b/i
  );
});

test("bundled delivery does not certify customs value or tax", async () => {
  const report = await fixture().run();
  assert.equal(report.consignmentIntrinsicGoodsValuePence, null);
  assert.equal(report.customerRetailGoodsTotalPence, null);
  assert.equal(report.customerRetailDeliveryTotalPence, null);
  assert.equal(report.finalRetailTaxPence, null);
  assert.equal(report.finalCustomerPayablePence, null);
  assert.equal(report.finalRetailTaxVerified, false);
  assert.equal(report.retailGoodsAndDeliveryAllocationVerified, false);
});

test("expiry blocks review", async () => {
  const f = fixture(row => { row.not_expired = false; });
  await assert.rejects(f.run(), error => error.status === 409);
});

test("a mismatched shipping method blocks review", async () => {
  const f = fixture(row => {
    row.validation_snapshot.items[0].shippingMethod = "Wrong";
  });
  await assert.rejects(f.run(), error => error.status === 409);
});

test("a changed line amount blocks review", async () => {
  const f = fixture(row => {
    row.validation_snapshot.items[0].totalGBP = "19.47";
  });
  await assert.rejects(f.run(), error => error.status === 409);
});

test("an unauthorised payment flag blocks review", async () => {
  const f = fixture(row => { row.payment_allowed = true; });
  await assert.rejects(f.run(), error => error.status === 409);
});

test("production mode blocks review without database access", async () => {
  const f = fixture(() => {}, { NODE_ENV: "production" });
  await assert.rejects(f.run(), error => error.status === 503);
  assert.equal(f.calls.length, 0);
});
