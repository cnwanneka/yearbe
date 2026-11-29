
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  path.join(__dirname, "../services/cjImportShippingAssessment.js"),
  "utf8"
);

function fixture(options = {}) {
  const calls = [];

  const checkout = {
    checkout_id: "checkout-test",
    revision: 2,
    status: "preview_validated",
    not_expired: true,
    preview_only: true,
    payment_allowed: false,
    currency: "GBP",
    amount_pence: 1800,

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
      totalGBP: "18.00",
      items: []
    },

    ...options.checkout
  };

  const catalogueRows = options.catalogueRows ?? [{
    id: 6,
    sku: "CJYD370592001AZ"
  }];

  class CheckoutSessionError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  const client = {
    async query(sql, params) {
      calls.push({ sql, params });

      if (sql.includes("FROM yearbe_cj_checkout_sessions")) {
        return {
          rowCount: 1,
          rows: [checkout]
        };
      }

      if (sql.includes("FROM cj_variants")) {
        const ids = params[0];
        const rows = catalogueRows.filter(
          row => ids.includes(row.id)
        );

        return {
          rowCount: rows.length,
          rows
        };
      }

      return {
        rowCount: 0,
        rows: []
      };
    },

    release() {
      calls.push({ sql: "RELEASE" });
    }
  };

  const pool = {
    connect: async () => client
  };

  const dependencyMap = {
    "../database/db": pool,

    "./cjImportEvidence": {
      listStoredImportEvidence: async () => [{
        evidence: "unverified note"
      }]
    },

    "./cjCheckoutSessions": {
      getCheckoutAccess: () => ({
        checkoutId: "checkout-test",
        tokenHash: "token-hash"
      }),
      CheckoutSessionError
    },

    "./cjSupplierEvidence": {
      assessCJSupplierEvidence: ({
        sku,
        destinationRegion,
        shippingMethod
      }) => {
        if (
          sku !== "CJYD370592001AZ" ||
          destinationRegion !== "GB" ||
          shippingMethod !== "CJPacket Ordinary"
        ) {
          return {
            supplierEvidenceFound: false
          };
        }

        return {
          supplierEvidenceFound: true,

          source: {
            ticketNumber: "T202611251229309301"
          },

          product: {
            proposedHsCode: "6114300090",
            hsClassificationVerified: false
          },

          shipping: {
            ddpClaimedByCJ: true,
            importerOfRecordVerified: false
          },

          supplierQuote: {
            combinedCentsReported: 931,
            quantityCovered: null,
            bindingForCheckout: false
          }
        };
      }
    }
  };

  const module = {
    exports: {}
  };

  const factory = vm.runInNewContext(
    `(function(require, module, exports, process) {
      ${source}
    })`,
    {
      console,
      Date,
      Map,
      Set,
      Number
    }
  );

  factory(
    name => {
      if (!(name in dependencyMap)) {
        throw Error(`Unexpected dependency: ${name}`);
      }

      return dependencyMap[name];
    },

    module,
    module.exports,

    {
      env: {
        NODE_ENV: options.nodeEnv ?? "development",
        YEARBE_CATALOGUE_PREVIEW: "1",
        STRIPE_SECRET_KEY: "sk_test_example"
      }
    }
  );

  const call = (revision = 2) =>
    module.exports.checkCJImportShippingAssessment({
      checkoutRevision: revision
    });

  return {
    call,
    calls,
    checkout
  };
}

test(
  "matching GB scarf correspondence does not authorise payment",
  async () => {
    const f = fixture();
    const result = await f.call();

    assert.equal(
      result.supplierCorrespondenceMatchCount,
      1
    );

    assert.equal(
      result.supplierCorrespondence[0].sku,
      "CJYD370592001AZ"
    );

    assert.equal(
      result.supplierCorrespondence[0]
        .supplierQuote.combinedCentsReported,
      931
    );

    assert.equal(result.recordedEvidenceCount, 1);
    assert.equal(result.trustedQuotedTotalPence, 1800);
    assert.equal(result.importShippingVerified, false);
    assert.equal(result.paymentAllowed, false);
    assert.equal(result.finalCustomerPayablePence, null);
    assert.equal(result.deliveryTerms, "unconfirmed");
    assert.equal(result.intrinsicGoodsValuePence, null);
    assert.equal(result.thresholdBand, "unknown");
    assert.equal(result.stripePaymentIntentCreated, false);
    assert.equal(result.supplierOrderCreated, false);

    assert.ok(
      f.calls.some(c => c.sql.includes("FROM cj_variants"))
    );

    assert.ok(
      f.calls.some(c => c.sql === "COMMIT")
    );
  }
);

test("does not match unrelated catalogue SKU", async () => {
  const r = await fixture({
    catalogueRows: [{
      id: 6,
      sku: "OTHER"
    }]
  }).call();

  assert.equal(r.supplierCorrespondenceMatchCount, 0);
  assert.equal(r.paymentAllowed, false);
});

test("does not match wrong shipping method", async () => {
  const f = fixture();

  f.checkout.checkout_request.items[0].shippingMethod =
    "Other Shipping";

  const r = await f.call();

  assert.equal(r.supplierCorrespondenceMatchCount, 0);
});

test("does not match Northern Ireland", async () => {
  const f = fixture();

  f.checkout.checkout_request.postcode = "BT1 1AA";

  const r = await f.call();

  assert.equal(r.deliveryTerritory, "northern_ireland");
  assert.equal(r.supplierCorrespondenceMatchCount, 0);
});

test(
  "unknown catalogue identity does not establish supplier evidence",
  async () => {
    const r = await fixture({
      catalogueRows: []
    }).call();

    assert.equal(r.supplierCorrespondenceMatchCount, 0);
    assert.equal(r.paymentAllowed, false);
  }
);

test("rejects changed checkout revision", async () => {
  await assert.rejects(
    fixture().call(3),
    error => error.status === 409
  );
});

test("disallows production mode", async () => {
  await assert.rejects(
    fixture({
      nodeEnv: "production"
    }).call(),
    error => error.status === 503
  );
});
