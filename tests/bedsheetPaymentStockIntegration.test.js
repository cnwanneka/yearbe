
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const UUID = "12345678-1234-4123-8123-123456789abc";
const SINGLE = "White Fitted Single Bedsheet";
const DOUBLE = "White Fitted Double Bedsheet";

function createFixture(options = {}) {
  const actions = [];
  const routes = new Map();
  const middleware = [];

  const enabled = options.enabled !== false;
  const stockAvailable = options.stockAvailable !== false;
  const verified = options.verified !== false;
  const acceptedEvent = options.acceptedEvent !== false;

  const order = {
    checkout_id: UUID,
    matching_checkout: options.matchingCheckout !== false,
    amount_pence: 2198,
    created_at: new Date(
      Date.now() - (options.oldOrder ? 86400000 : 1000)
    ).toISOString(),
    stripe_payment_intent_id: options.existingIntent
      ? "pi_123"
      : null,
    status: "pending"
  };

  function paymentIntent(
    status = verified ? "succeeded" : "requires_payment_method"
  ) {
    return {
      id: "pi_123",
      client_secret: "secret_test",
      livemode: false,
      currency: "gbp",
      amount: 2198,
      amount_received: status === "succeeded" ? 2198 : 0,
      status,
      metadata: {
        checkout_id: UUID,
        source: "yearbe_bedsheets"
      }
    };
  }

  const pool = {
    async query(sql, args = []) {
      // Accept SQL regardless of indentation or line breaks.
      const query = sql.replace(/\s+/g, " ").trim();

      if (/^INSERT INTO yearbe_bedsheet_orders\b/i.test(query)) {
        actions.push("insert-order");

        return {
          rowCount: 1,
          rows: []
        };
      }

      if (/\bmatching_checkout\b/i.test(query)) {
        actions.push("match-order");

        return {
          rowCount: 1,
          rows: [order]
        };
      }

      if (
        /\bSET stripe_payment_intent_id\s*=\s*\$2\b/i.test(query)
      ) {
        actions.push("associate-intent");
        order.stripe_payment_intent_id = args[1];

        return {
          rowCount: 1,
          rows: []
        };
      }

      // FIX: Recognise multiline SELECT * FROM queries.
      if (
        /^SELECT \* FROM yearbe_bedsheet_orders\b/i.test(query)
      ) {
        actions.push("fetch-order");

        return {
          rowCount: 1,
          rows: [order]
        };
      }

      throw new Error(
        `Unexpected SQL: ${query.slice(0, 110)}`
      );
    }
  };

  const stock = {
    async reserveBedsheetStock({ checkoutId, items }) {
      actions.push("reserve-stock");

      assert.equal(checkoutId, UUID);
      assert.equal(items.length, 2);

      if (!stockAvailable) {
        const error = new Error(
          "Bedsheets are out of stock"
        );

        error.name = "BedsheetStockError";
        error.status = 409;

        throw error;
      }

      return {
        status: "reserved"
      };
    },

    async commitVerifiedBedsheetPayment(intent) {
      actions.push("commit-verified-stock");

      assert.equal(intent.id, "pi_123");
      assert.equal(intent.metadata.checkout_id, UUID);

      return {
        status: "paid"
      };
    }
  };

  const stripe = {
    paymentIntents: {
      async create(details, options) {
        actions.push("stripe-create");

        assert.equal(details.amount, 2198);
        assert.equal(details.currency, "gbp");

        assert.equal(
          options.idempotencyKey,
          `yearbe-bedsheets-${UUID}`
        );

        return paymentIntent(
          "requires_payment_method"
        );
      },

      async retrieve() {
        actions.push("stripe-retrieve");

        return paymentIntent();
      }
    },

    webhooks: {
      constructEvent() {
        actions.push("signature-check");

        if (!acceptedEvent) {
          throw new Error(
            "Invalid signature"
          );
        }

        return {
          livemode: false,
          type: "payment_intent.succeeded",
          data: {
            object: paymentIntent()
          }
        };
      }
    }
  };

  const source = fs.readFileSync(
    path.join(
      __dirname,
      "../routes/bedsheetPayment.js"
    ),
    "utf8"
  );

  const moduleObject = {
    exports: {}
  };

  const dependencies = {
    express: {
      Router() {
        return {
          use(fn) {
            middleware.push(fn);
          },

          post(url, fn) {
            routes.set(url, fn);
          }
        };
      }
    },

    "../database/db": pool,

    "../services/bedsheetCatalogue": {
      BedsheetBasketError:
        class BedsheetBasketError extends Error {},

      quoteBedsheetBasket(cart) {
        assert.equal(cart.length, 2);

        return {
          items: [
            {
              title: DOUBLE,
              quantity: 1,
              unitPricePence: 1199,
              price: "11.99"
            },
            {
              title: SINGLE,
              quantity: 1,
              unitPricePence: 999,
              price: "9.99"
            }
          ],
          amountPence: 2198
        };
      }
    },

    "../services/bedsheetPaymentMode": {
      getBedsheetPaymentMode: () => ({
        enabled,
        expectedLivemode: false,
        webhookConfigured: true
      })
    },

    "../services/bedsheetStock": stock,

    stripe() {
      actions.push("stripe-instantiated");

      return stripe;
    }
  };

  const factory = vm.runInNewContext(
    `(function(require, module, exports, process, Buffer) {
      ${source}
    })`,
    {
      Object,
      String,
      Number,
      Date,
      RegExp,
      Error,
      Buffer,
      console
    }
  );

  factory(
    name => {
      if (
        !Object.prototype.hasOwnProperty.call(
          dependencies,
          name
        )
      ) {
        throw new Error(
          `Unexpected module: ${name}`
        );
      }

      return dependencies[name];
    },
    moduleObject,
    moduleObject.exports,
    {
      env: {
        STRIPE_SECRET_KEY: "sk_test_placeholder",
        STRIPE_WEBHOOK_SECRET: "whsec_placeholder"
      }
    },
    Buffer
  );

  function response() {
    return {
      code: 200,
      body: null,

      set() {},

      status(code) {
        this.code = code;
        return this;
      },

      json(body) {
        this.body = body;
        return this;
      }
    };
  }

  const request = {
    body: {
      checkoutId: UUID,

      cart: [
        {
          title: DOUBLE,
          quantity: 1
        },
        {
          title: SINGLE,
          quantity: 1
        }
      ],

      deliveryDetails: {
        firstName: "Test",
        lastName: "Customer",
        email: "test@example.invalid",
        address: "1 Example Road\nSlough\nSL1 1AA",
        postcode: "SL1 1AA"
      }
    }
  };

  return {
    actions,
    routes,
    middleware,
    order,
    request,
    response,
    handler: moduleObject.exports.handleWebhook
  };
}

test(
  "reserves stock before creating Stripe payment",
  async () => {
    const fixture = createFixture();
    const res = fixture.response();

    await fixture.routes.get("/")(
      fixture.request,
      res
    );

    assert.equal(res.code, 200);
    assert.equal(res.body.amount, 2198);

    assert.deepEqual(
      fixture.actions.filter(
        action => action !== "stripe-instantiated"
      ),
      [
        "insert-order",
        "match-order",
        "reserve-stock",
        "stripe-create",
        "associate-intent"
      ]
    );
  }
);

test(
  "out of stock prevents Stripe payment creation",
  async () => {
    const fixture = createFixture({
      stockAvailable: false
    });

    const res = fixture.response();

    await fixture.routes.get("/")(
      fixture.request,
      res
    );

    assert.equal(res.code, 409);
    assert.match(
      res.body.error,
      /out of stock/i
    );

    assert.ok(
      !fixture.actions.includes("stripe-create")
    );
  }
);

test(
  "changed checkout cannot reserve stock",
  async () => {
    const fixture = createFixture({
      matchingCheckout: false
    });

    const res = fixture.response();

    await fixture.routes.get("/")(
      fixture.request,
      res
    );

    assert.equal(res.code, 409);

    assert.ok(
      !fixture.actions.includes("reserve-stock")
    );

    assert.ok(
      !fixture.actions.includes("stripe-create")
    );
  }
);

test(
  "expired checkout cannot reserve stock",
  async () => {
    const fixture = createFixture({
      oldOrder: true
    });

    const res = fixture.response();

    await fixture.routes.get("/")(
      fixture.request,
      res
    );

    assert.equal(res.code, 409);

    assert.ok(
      !fixture.actions.includes("reserve-stock")
    );
  }
);

test(
  "verified payment commits reserved stock",
  async () => {
    const fixture = createFixture({
      existingIntent: true
    });

    const res = fixture.response();

    await fixture.routes.get("/verify")(
      {
        body: {
          checkoutId: UUID
        }
      },
      res
    );

    assert.equal(res.code, 200);
    assert.equal(res.body.paid, true);

    assert.ok(
      fixture.actions.includes("stripe-retrieve")
    );

    assert.ok(
      fixture.actions.includes("commit-verified-stock")
    );
  }
);

test(
  "signed webhook commits the verified stock",
  async () => {
    const fixture = createFixture({
      existingIntent: true
    });

    const res = fixture.response();

    await fixture.handler(
      {
        headers: {
          "stripe-signature": "valid"
        },
        body: Buffer.from("signed-event")
      },
      res
    );

    assert.equal(res.code, 200);
    assert.equal(res.body.received, true);

    assert.ok(
      fixture.actions.includes("signature-check")
    );

    assert.ok(
      fixture.actions.includes("commit-verified-stock")
    );
  }
);

test(
  "invalid webhook signature cannot commit stock",
  async () => {
    const fixture = createFixture({
      acceptedEvent: false
    });

    const res = fixture.response();

    await fixture.handler(
      {
        headers: {
          "stripe-signature": "invalid"
        },
        body: Buffer.from("bad-event")
      },
      res
    );

    assert.equal(res.code, 400);

    assert.ok(
      !fixture.actions.includes("commit-verified-stock")
    );
  }
);

test(
  "unconfirmed payment cannot commit stock",
  async () => {
    const fixture = createFixture({
      existingIntent: true,
      verified: false
    });

    const res = fixture.response();

    await fixture.routes.get("/verify")(
      {
        body: {
          checkoutId: UUID
        }
      },
      res
    );

    assert.equal(res.code, 409);

    assert.ok(
      !fixture.actions.includes("commit-verified-stock")
    );
  }
);

test(
  "production checkout stays locked",
  () => {
    const fixture = createFixture({
      enabled: false
    });

    assert.ok(
      !fixture.actions.includes("stripe-instantiated")
    );

    const res = fixture.response();

    fixture.middleware[0](
      {},
      res,
      () => {
        throw new Error(
          "Production checkout should be disabled"
        );
      }
    );

    assert.equal(res.code, 503);
  }
);
