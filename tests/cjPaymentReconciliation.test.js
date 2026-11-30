
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  path.join(__dirname, "../services/cjPaymentReconciliation.js"),
  "utf8"
);

const ID = "0c309cce-d9db-4f10-991b-b313ccea9897";

function fixture({
  mutate = () => {},
  records = [],
  env = {},
  missing = false
} = {}) {
  const actions = [];

  const checkout = {
    checkout_id: ID,
    revision: 1,
    status: "preview_validated",
    not_expired: true,
    preview_only: true,
    payment_allowed: false,
    currency: "GBP",
    amount_pence: 1948,
    validation_snapshot: {
      success: true,
      validated: true,
      previewOnly: true,
      paymentAllowed: false,
      currency: "GBP",
      totalGBP: "19.48"
    }
  };

  mutate(checkout);

  const record = overrides => ({
    id: 10,
    checkout_revision: 1,
    subtotal_pence: 1948,
    tax_pence: 0,
    amount_pence: 1948,
    currency: "GBP",
    tax_verified: false,
    warehouse_inventory_verified: false,
    stripe_payment_intent_id: null,
    idempotency_key: `cj-db-lock-test-${ID}-r1`,
    status: "prepared",
    ...overrides
  });

  const db = {
    async connect() {
      actions.push("connect");

      return {
        async query(sql, params) {
          actions.push(sql.trim());

          if (sql.includes("FROM yearbe_cj_checkout_sessions")) {
            return missing
              ? { rowCount: 0, rows: [] }
              : { rowCount: 1, rows: [checkout] };
          }

          if (sql.includes("FROM yearbe_cj_test_payments")) {
            return {
              rowCount: records.length,
              rows: records.map(record)
            };
          }

          return { rowCount: 0, rows: [] };
        },

        release() {
          actions.push("release");
        }
      };
    }
  };

  class CheckoutSessionError extends Error {
    constructor(message, status = 400) {
      super(message);
      this.status = status;
    }
  }

  const dependencies = {
    "../database/db": db,

    "./cjCheckoutSessions": {
      getCheckoutAccess(body) {
        if (body.checkoutToken !== "mock-token") {
          throw new CheckoutSessionError(
            "Invalid token",
            401
          );
        }

        return {
          checkoutId: body.checkoutId,
          tokenHash: "hashed"
        };
      },

      CheckoutSessionError
    }
  };

  const module = { exports: {} };

  const load = vm.runInNewContext(
    `(function(require,module,exports,process){${source}\n})`,
    {
      Number,
      String,
      Array,
      Object,
      Set,
      Date,
      Error
    }
  );

  load(
    name => {
      if (!Object.hasOwn(dependencies, name)) {
        throw new Error(name);
      }

      return dependencies[name];
    },

    module,
    module.exports,

    {
      env: {
        NODE_ENV: env.NODE_ENV ?? "development",
        YEARBE_CATALOGUE_PREVIEW:
          env.YEARBE_CATALOGUE_PREVIEW ?? "1",
        STRIPE_SECRET_KEY:
          env.STRIPE_SECRET_KEY ?? "sk_test_mock"
      }
    }
  );

  return {
    actions,
    record,

    run: (token = "mock-token", revision = 1) =>
      module.exports.checkCJPaymentReconciliation({
        checkoutId: ID,
        checkoutToken: token,
        checkoutRevision: revision
      })
  };
}

function onlyReadQueries(actions) {
  assert.ok(
    actions.some(x => x.includes("BEGIN TRANSACTION"))
  );

  assert.ok(
    actions.some(x => x === "COMMIT")
  );

  assert.ok(
    actions.some(x => x === "release")
  );

  const SQL = actions.filter(
    x => x.startsWith("SELECT")
  );

  assert.equal(SQL.length, 2);

  assert.ok(
    SQL.every(
      x => !/\b(FOR UPDATE|INSERT|DELETE|UPDATE)\b/.test(x)
    )
  );
}

test(
  "no payment record is distinct from a successful payment",
  async () => {
    const f = fixture();
    const result = await f.run();

    assert.equal(result.status, "no_payment_record");
    assert.equal(result.recordCount, 0);
    assert.equal(result.readyForPayment, false);
    assert.equal(result.paymentAllowed, false);
    assert.equal(
      result.stripePaymentIntentCreatedByThisCheck,
      false
    );

    onlyReadQueries(f.actions);
  }
);

test(
  "matching DB-only lock test is not a Stripe payment",
  async () => {
    const f = fixture();
    const g = fixture({
      records: [f.record({})]
    });

    const result = await g.run();

    assert.equal(result.status, "db_lock_test_only");
    assert.equal(result.investigationRequired, false);
    assert.equal(result.records[0].dbLockTestOnly, true);
    assert.equal(result.paymentAllowed, false);

    onlyReadQueries(g.actions);
  }
);

test(
  "incorrect amount requires investigation",
  async () => {
    const f = fixture();
    const g = fixture({
      records: [f.record({ amount_pence: 1999 })]
    });

    const result = await g.run();

    assert.equal(
      result.status,
      "investigation_required"
    );
  }
);

test(
  "unexpected succeeded status is not proof of a valid charge",
  async () => {
    const f = fixture();
    const g = fixture({
      records: [f.record({ status: "succeeded" })]
    });

    const result = await g.run();

    assert.equal(
      result.status,
      "investigation_required"
    );
    assert.equal(result.paymentAllowed, false);
  }
);

test(
  "Stripe intent reference requires manual investigation",
  async () => {
    const f = fixture();
    const g = fixture({
      records: [
        f.record({
          stripe_payment_intent_id: "pi_mock"
        })
      ]
    });

    const result = await g.run();

    assert.equal(
      result.records[0].hasStripePaymentIntentReference,
      true
    );
    assert.equal(result.investigationRequired, true);
  }
);

test(
  "multiple payment records require investigation",
  async () => {
    const f = fixture();

    const g = fixture({
      records: [
        f.record({}),
        f.record({ id: 11 })
      ]
    });

    assert.equal(
      (await g.run()).status,
      "investigation_required"
    );
  }
);

test(
  "expired checkout can be audited but never paid",
  async () => {
    const f = fixture({
      mutate: checkout => {
        checkout.not_expired = false;
      }
    });

    const result = await f.run();

    assert.equal(
      result.status,
      "investigation_required"
    );
    assert.equal(result.paymentAllowed, false);
  }
);

test(
  "changed checkout revision fails closed",
  async () => {
    const f = fixture();

    await assert.rejects(
      f.run("mock-token", 2),
      error => error.status === 409
    );

    assert.ok(
      f.actions.some(x => x === "ROLLBACK")
    );
  }
);

test(
  "incorrect token stops before database connection",
  async () => {
    const f = fixture();

    await assert.rejects(
      f.run("wrong"),
      error => error.status === 401
    );

    assert.equal(f.actions.length, 0);
  }
);

test(
  "missing checkout returns 404",
  async () => {
    const f = fixture({ missing: true });

    await assert.rejects(
      f.run(),
      error => error.status === 404
    );
  }
);

test(
  "production mode cannot access reconciliation",
  async () => {
    const f = fixture({
      env: {
        NODE_ENV: "production"
      }
    });

    await assert.rejects(
      f.run(),
      error => error.status === 503
    );

    assert.equal(f.actions.length, 0);
  }
);

test(
  "live Stripe configuration cannot access reconciliation",
  async () => {
    const f = fixture({
      env: {
        STRIPE_SECRET_KEY: "sk_live_mock"
      }
    });

    await assert.rejects(
      f.run(),
      error => error.status === 503
    );

    assert.equal(f.actions.length, 0);
  }
);
