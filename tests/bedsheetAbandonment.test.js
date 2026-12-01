
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ID = "12345678-1234-4123-8123-123456789abc";
const TITLE = "White Fitted Single Bedsheet";

function loadModule(relativeFile, mocks) {
  const source = fs.readFileSync(path.join(__dirname, "..", relativeFile), "utf8");
  const mod = { exports: {} };
  const compile = vm.runInNewContext(
    `(function(require, module, exports) { ${source}\n})`,
    { console, Buffer, Date, Set, Map, Number, Object, JSON, Error }
  );
  compile(name => {
    if (!(name in mocks)) throw new Error(`Unexpected require: ${name}`);
    return mocks[name];
  }, mod, mod.exports);
  return mod.exports;
}

function intent(overrides = {}) {
  return {
    id: "pi_test_123",
    status: "canceled",
    livemode: false,
    currency: "gbp",
    amount: 1998,
    amount_received: 0,
    metadata: { source: "yearbe_bedsheets", checkout_id: ID },
    ...overrides
  };
}

function releaseFixture(options = {}) {
  const state = {
    orderStatus: "pending",
    reservationStatus: "reserved",
    available: 10,
    reserved: options.reserved ?? 2,
    sold: 0
  };
  let original;
  let rollbacks = 0;
  const cart = [{ title: TITLE, quantity: 2, unitPricePence: 999, price: "9.99" }];

  const client = {
    async query(sql, args = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      if (q === "BEGIN") { original = { ...state }; return { rows: [] }; }
      if (q === "COMMIT") return { rows: [] };
      if (q === "ROLLBACK") { Object.assign(state, original); rollbacks++; return { rows: [] }; }
      if (q.startsWith("SET LOCAL")) return { rows: [] };
      if (q.startsWith("SELECT checkout_id, cart")) {
        return { rows: [{
          checkout_id: ID, cart, amount_pence: 1998,
          status: state.orderStatus, stripe_payment_intent_id: "pi_test_123"
        }] };
      }
      if (q.startsWith("SELECT status, items")) {
        return { rows: [{
          status: state.reservationStatus,
          items: [{ title: TITLE, quantity: 2 }]
        }] };
      }
      if (q.startsWith("UPDATE yearbe_bedsheet_stock SET")) {
        if (state.reserved < args[1]) return { rowCount: 0, rows: [] };
        state.reserved -= args[1];
        state.available += args[1];
        return { rowCount: 1, rows: [{ product_title: args[0] }] };
      }
      if (q.startsWith("UPDATE yearbe_bedsheet_stock_reservations")) {
        if (state.reservationStatus !== "reserved") return { rowCount: 0, rows: [] };
        state.reservationStatus = "released";
        return { rowCount: 1, rows: [{ checkout_id: ID }] };
      }
      if (q.startsWith("UPDATE yearbe_bedsheet_orders")) {
        if (state.orderStatus !== "pending") return { rowCount: 0, rows: [] };
        state.orderStatus = "abandoned";
        return { rowCount: 1, rows: [{ checkout_id: ID }] };
      }
      throw new Error(`Unexpected query: ${q}`);
    },
    release() {}
  };

  const stockError = class BedsheetStockError extends Error {
    constructor(message, status = 409) { super(message); this.status = status; }
  };
  const api = loadModule("services/bedsheetStockRelease.js", {
    "../database/db": { connect: async () => client },
    "./bedsheetStock": {
      normalizeLines(items) { return items.map(x => ({ title: x.title, quantity: x.quantity })); },
      BedsheetStockError: stockError
    },
    "./bedsheetPaymentMode": {
      getBedsheetPaymentMode: () => ({ enabled: true, expectedLivemode: false })
    }
  });
  return { ...api, state, counters: () => ({ rollbacks }) };
}

test("canceled intent releases stock and records abandoned order", async () => {
  const f = releaseFixture();
  const result = await f.releaseCanceledBedsheetReservation(intent());
  assert.equal(result.status, "released");
  assert.equal(result.reused, false);
  assert.equal(f.state.available, 12);
  assert.equal(f.state.reserved, 0);
  assert.equal(f.state.orderStatus, "abandoned");
  assert.equal(f.state.reservationStatus, "released");
});

test("a repeated cancellation does not release stock twice", async () => {
  const f = releaseFixture();
  await f.releaseCanceledBedsheetReservation(intent());
  const result = await f.releaseCanceledBedsheetReservation(intent());
  assert.equal(result.reused, true);
  assert.equal(f.state.available, 12);
});

test("a succeeded intent cannot release stock", async () => {
  const f = releaseFixture();
  await assert.rejects(f.releaseCanceledBedsheetReservation(intent({ status: "succeeded", amount_received: 1998 })), /verification failed/);
  assert.equal(f.state.reserved, 2);
});

test("a canceled intent with received money cannot release stock", async () => {
  const f = releaseFixture();
  await assert.rejects(f.releaseCanceledBedsheetReservation(intent({ amount_received: 100 })), /verification failed/);
});

test("an inconsistent stock counter rolls back every change", async () => {
  const f = releaseFixture({ reserved: 1 });
  await assert.rejects(f.releaseCanceledBedsheetReservation(intent()), /inconsistent/);
  assert.equal(f.state.reserved, 1);
  assert.equal(f.state.available, 10);
  assert.equal(f.state.orderStatus, "pending");
  assert.equal(f.counters().rollbacks, 1);
});

function workerFixture({ paymentStatus = "requires_payment_method", hasIntent = true, received = 0, validMetadata = true } = {}) {
  const actions = [];
  const item = {
    checkout_id: ID,
    stripe_payment_intent_id: hasIntent ? "pi_test_123" : null,
    amount_pence: 1998
  };
  let status = paymentStatus;
  const stripe = {
    paymentIntents: {
      async retrieve() { actions.push("retrieve"); return intent({
        status, amount_received: received,
        metadata: validMetadata ? intent().metadata : { source: "elsewhere", checkout_id: ID }
      }); },
      async cancel() {
        actions.push("cancel");
        status = "canceled";
        return intent({ status, amount_received: 0 });
      }
    }
  };
  const api = loadModule("services/reconcileAbandonedBedsheets.js", {
    "../database/db": { query: async () => ({ rows: [item] }) },
    "./bedsheetPaymentMode": { getBedsheetPaymentMode: () => ({ enabled: true, expectedLivemode: false }) },
    "./bedsheetStock": { commitVerifiedBedsheetPayment: async () => actions.push("commit") },
    "./bedsheetStockRelease": { releaseCanceledBedsheetReservation: async () => actions.push("release") }
  });
  return { ...api, actions, stripe };
}

test("dry run never cancels or releases", async () => {
  const f = workerFixture();
  const rows = await f.reconcileAbandonedBedsheets({ stripe: f.stripe });
  assert.equal(rows[0].action, "would_cancel_then_release");
  assert.deepEqual(f.actions, ["retrieve"]);
});

test("apply cancels Stripe before releasing inventory", async () => {
  const f = workerFixture();
  const rows = await f.reconcileAbandonedBedsheets({ stripe: f.stripe, apply: true });
  assert.equal(rows[0].action, "stock_released");
  assert.deepEqual(f.actions, ["retrieve", "cancel", "release"]);
});

test("an already successful payment commits, not releases", async () => {
  const f = workerFixture({ paymentStatus: "succeeded", received: 1998 });
  const rows = await f.reconcileAbandonedBedsheets({ stripe: f.stripe, apply: true });
  assert.equal(rows[0].action, "paid_committed");
  assert.deepEqual(f.actions, ["retrieve", "commit"]);
});

test("missing Stripe ID triggers review rather than release", async () => {
  const f = workerFixture({ hasIntent: false });
  const rows = await f.reconcileAbandonedBedsheets({ stripe: f.stripe, apply: true });
  assert.equal(rows[0].action, "review_required");
  assert.deepEqual(f.actions, []);
});

test("processing payment triggers review rather than cancel", async () => {
  const f = workerFixture({ paymentStatus: "processing" });
  const rows = await f.reconcileAbandonedBedsheets({ stripe: f.stripe, apply: true });
  assert.equal(rows[0].action, "review_required");
  assert.deepEqual(f.actions, ["retrieve"]);
});

test("a mismatched Stripe identity cannot release stock", async () => {
  const f = workerFixture({ validMetadata: false });
  const rows = await f.reconcileAbandonedBedsheets({ stripe: f.stripe, apply: true });
  assert.equal(rows[0].action, "review_required");
  assert.deepEqual(f.actions, ["retrieve"]);
});
