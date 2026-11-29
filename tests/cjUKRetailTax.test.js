
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  path.join(__dirname, "../services/cjUKRetailTax.js"),
  "utf8"
);

function setup(options = {}) {
  const calls = [];

  const checkout = {
    checkout_id: "test-checkout",
    revision: 1,
    status: "preview_validated",
    preview_only: true,
    payment_allowed: false,
    not_expired: true,
    currency: "GBP",
    amount_pence: 1951,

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
      totalGBP: "19.51",
      items: [{
        variantId: 6,
        quantity: 2,
        requiresProcurement: true
      }]
    },

    ...options.checkout
  };

  class CheckoutSessionError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  const client = {
    async query(sql, args) {
      calls.push({
        action: "query",
        sql,
        args
      });

      if (
        options.lockError &&
        sql.includes("FOR UPDATE")
      ) {
        const error = new Error("lock timeout");
        error.code = "55P03";
        throw error;
      }

      if (sql.includes("FROM yearbe_cj_checkout_sessions")) {
        return options.notFound
          ? { rowCount: 0, rows: [] }
          : { rowCount: 1, rows: [checkout] };
      }

      return {
        rowCount: 0,
        rows: []
      };
    },

    release() {
      calls.push({
        action: "release"
      });
    }
  };

  const deps = {
    "../database/db": {
      connect: async () => client
    },

    "./cjCheckoutSessions": {
      getCheckoutAccess: () => ({
        checkoutId: "test-checkout",
        tokenHash: "hashed-token"
      }),

      CheckoutSessionError
    }
  };

  const module = {
    exports: {}
  };

  const factory = vm.runInNewContext(
    `(function (require, module, exports, process) {
      ${source}
    })`,
    {
      Date,
      Number,
      String,
      Array,
      Object,
      RegExp,
      Error
    }
  );

  factory(
    name => {
      if (!Object.prototype.hasOwnProperty.call(deps, name)) {
        throw Error("Unexpected dependency: " + name);
      }

      return deps[name];
    },

    module,
    module.exports,

    {
      env: {
        NODE_ENV: options.nodeEnv || "development",
        YEARBE_CATALOGUE_PREVIEW: options.previewEnv ?? "1",
        STRIPE_SECRET_KEY: options.stripeKey ?? "sk_test_example",

        ...(options.vatSetting === undefined
          ? {}
          : { YEARBE_UK_VAT_REGISTERED: options.vatSetting })
      }
    }
  );

  return {
    calls,
    checkout,

    run: (revision = 1) =>
      module.exports.checkCJUKRetailTax({
        checkoutRevision: revision
      })
  };
}

function assertBlocked(result) {
  assert.equal(result.success, true);
  assert.equal(result.mode, "cj_uk_retail_tax_preview");
  assert.equal(result.status, "unverified");

  assert.equal(result.trustedQuotedTotalPence, 1951);
  assert.equal(result.quoteCurrency, "GBP");

  assert.equal(result.ukVATAtCheckoutPence, null);
  assert.equal(result.importVATPence, null);
  assert.equal(result.finalCustomerPayablePence, null);

  assert.equal(result.finalRetailTaxVerified, false);
  assert.equal(result.approvedForPayment, false);
  assert.equal(result.readyForPayment, false);
  assert.equal(result.paymentAllowed, false);

  assert.equal(result.previewOnly, true);
  assert.equal(result.readOnly, true);

  assert.equal(result.stripePaymentIntentCreated, false);
  assert.equal(result.supplierOrderCreated, false);

  assert.ok(
    Array.isArray(result.blockers) &&
    result.blockers.length > 0
  );
}

test(
  "GB factory procurement is reported but retail VAT and payment stay unverified",
  async () => {
    const fixture = setup({ vatSetting: "false" });
    const result = await fixture.run();

    assertBlocked(result);

    assert.equal(result.territory, "great_britain");
    assert.equal(
      result.merchantVatRegistration,
      "not_registered_owner_declared"
    );
    assert.equal(result.supplierProcurementReported, true);
    assert.equal(result.goodsLocationAtSale, "unverified");
    assert.equal(result.thresholdBand, "unknown");

    assert.ok(
      fixture.calls.some(c => c.sql?.includes("FOR UPDATE"))
    );

    assert.ok(
      fixture.calls.some(c => c.sql === "COMMIT")
    );
  }
);

test(
  "owner declaring VAT registration is not accepted as proof",
  async () => {
    const result = await setup({
      vatSetting: "true"
    }).run();

    assertBlocked(result);
    assert.equal(
      result.merchantVatRegistration,
      "registered_unverified"
    );
    assert.equal(result.vatRegistrationVerified, false);
  }
);

test(
  "missing VAT setting does not assume registered or tax-free",
  async () => {
    const result = await setup().run();

    assertBlocked(result);
    assert.equal(
      result.merchantVatRegistration,
      "not_confirmed"
    );
  }
);

test(
  "reported warehouse-only stock does not prove goods located in GB at sale",
  async () => {
    const fixture = setup();

    fixture.checkout.validation_snapshot
      .items[0].requiresProcurement = false;

    const result = await fixture.run();

    assert.equal(result.supplierProcurementReported, false);
    assert.equal(result.goodsLocationAtSale, "unverified");
    assertBlocked(result);
  }
);

test(
  "Northern Ireland is distinct from Great Britain",
  async () => {
    const fixture = setup();

    fixture.checkout.checkout_request.postcode = "BT1 1AA";

    const result = await fixture.run();

    assert.equal(result.territory, "northern_ireland");
    assertBlocked(result);
  }
);

test(
  "Jersey or Guernsey postcodes are unsupported",
  async () => {
    const fixture = setup();

    fixture.checkout.checkout_request.postcode = "JE2 3AB";

    const result = await fixture.run();

    assert.equal(result.territory, "unsupported");
    assertBlocked(result);
  }
);

test(
  "unparseable postcode gives no GB conclusion",
  async () => {
    const fixture = setup();

    fixture.checkout.checkout_request.postcode = "??";

    const result = await fixture.run();

    assert.equal(result.territory, "unconfirmed");
    assertBlocked(result);
  }
);

test(
  "unsupported destination gives no GB conclusion",
  async () => {
    const fixture = setup();

    fixture.checkout.checkout_request.destination = "US";

    const result = await fixture.run();

    assert.equal(result.territory, "unsupported");
    assertBlocked(result);
  }
);

test(
  "revision mismatch rejects checkout and rolls back",
  async () => {
    const fixture = setup();

    await assert.rejects(
      fixture.run(2),
      error => error.status === 409
    );

    assert.ok(
      fixture.calls.some(c => c.sql === "ROLLBACK")
    );

    assert.ok(
      fixture.calls.some(c => c.action === "release")
    );
  }
);

test(
  "snapshot amount mismatch rejects checkout",
  async () => {
    const fixture = setup({
      checkout: {
        amount_pence: 2000
      }
    });

    await assert.rejects(
      fixture.run(),
      error => error.status === 409
    );

    assert.ok(
      fixture.calls.some(c => c.sql === "ROLLBACK")
    );
  }
);

test(
  "missing checkout record is rejected",
  async () => {
    const fixture = setup({
      notFound: true
    });

    await assert.rejects(
      fixture.run(),
      error => error.status === 404
    );

    assert.ok(
      fixture.calls.some(c => c.sql === "ROLLBACK")
    );
  }
);

test(
  "production cannot enter tax preview",
  async () => {
    const fixture = setup({
      nodeEnv: "production"
    });

    await assert.rejects(
      fixture.run(),
      error => error.status === 503
    );

    assert.equal(fixture.calls.length, 0);
  }
);

test(
  "test Stripe key is required",
  async () => {
    const fixture = setup({
      stripeKey: "sk_live_example"
    });

    await assert.rejects(
      fixture.run(),
      error => error.status === 503
    );

    assert.equal(fixture.calls.length, 0);
  }
);

test(
  "database lock timeout is a retryable 409",
  async () => {
    const fixture = setup({
      lockError: true
    });

    await assert.rejects(
      fixture.run(),
      error => error.status === 409
    );

    assert.ok(
      fixture.calls.some(c => c.sql === "ROLLBACK")
    );
  }
);

test(
  "missing basket items cannot produce tax assessment",
  async () => {
    const fixture = setup();

    fixture.checkout.checkout_request.items = [];

    await assert.rejects(
      fixture.run(),
      error => error.status === 409
    );

    assert.ok(
      fixture.calls.some(c => c.sql === "ROLLBACK")
    );
  }
);
