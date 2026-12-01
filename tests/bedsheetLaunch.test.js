
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
  BED_SHEET_PRICES_PENCE,
  quoteBedsheetBasket
} = require("../services/bedsheetCatalogue");

const {
  getBedsheetPaymentMode
} = require("../services/bedsheetPaymentMode");

const HOME = fs.readFileSync(
  path.join(__dirname, "../src/components/Home.js"),
  "utf8"
);

function single(quantity = 1) {
  return {
    title: "White Fitted Single Bedsheet",
    quantity,
    price: "0.01"
  };
}

function double(quantity = 1) {
  return {
    title: "White Fitted Double Bedsheet",
    quantity,
    price: "0.01"
  };
}

test("trusted single bedsheet price is £9.99", () => {
  assert.equal(
    BED_SHEET_PRICES_PENCE[single().title],
    999
  );

  assert.equal(
    quoteBedsheetBasket([single()]).amountPence,
    999
  );
});

test("trusted double bedsheet price is £11.99", () => {
  assert.equal(
    BED_SHEET_PRICES_PENCE[double().title],
    1199
  );

  assert.equal(
    quoteBedsheetBasket([double()]).amountPence,
    1199
  );
});

test("server ignores a forged browser price", () => {
  const result = quoteBedsheetBasket([
    single(2),
    double(1)
  ]);

  assert.equal(result.amountPence, 3197);
  assert.equal(result.items.length, 2);
});

test("home page displays the correct prices", () => {
  assert.match(
    HOME,
    /title="White Fitted Single Bedsheet"\s+price="9\.99"/
  );

  assert.match(
    HOME,
    /title="White Fitted Double Bedsheet"\s+price="11\.99"/
  );
});

test("invalid quantities and duplicate products fail", () => {
  assert.throws(() => quoteBedsheetBasket([single(0)]));
  assert.throws(() => quoteBedsheetBasket([single(21)]));
  assert.throws(() => quoteBedsheetBasket([
    single(),
    single()
  ]));
});

test("CJ products cannot enter bedsheet checkout", () => {
  assert.throws(() => quoteBedsheetBasket([{
    ...single(),
    source: "cj",
    previewOnly: true
  }]));
});

test("development test mode remains available", () => {
  const mode = getBedsheetPaymentMode({
    NODE_ENV: "development",
    STRIPE_SECRET_KEY: "sk_test_example",
    STRIPE_WEBHOOK_SECRET: "whsec_example"
  });

  assert.equal(mode.enabled, true);
  assert.equal(mode.mode, "test");
  assert.equal(mode.expectedLivemode, false);
});

test("production live payments remain blocked", () => {
  const mode = getBedsheetPaymentMode({
    NODE_ENV: "production",
    YEARBE_BEDSHEET_LIVE_ENABLED: "1",
    STRIPE_SECRET_KEY: "sk_live_example",
    STRIPE_WEBHOOK_SECRET: "whsec_example"
  });

  assert.equal(mode.enabled, false);
  assert.equal(mode.mode, "disabled");
});

test("development with live key fails closed", () => {
  const mode = getBedsheetPaymentMode({
    NODE_ENV: "development",
    STRIPE_SECRET_KEY: "sk_live_example"
  });

  assert.equal(mode.enabled, false);
});

test("production with test key fails closed", () => {
  const mode = getBedsheetPaymentMode({
    NODE_ENV: "production",
    STRIPE_SECRET_KEY: "sk_test_example"
  });

  assert.equal(mode.enabled, false);
});

function loadPaymentRoute(env) {
  const source = fs.readFileSync(
    path.join(__dirname, "../routes/bedsheetPayment.js"),
    "utf8"
  );

  const routes = new Map();
  const middleware = [];
  let stripeConstructed = false;

  const router = {
    use(fn) {
      middleware.push(fn);
    },
    post(url, fn) {
      routes.set(url, fn);
    }
  };

  const module = { exports: {} };

  const dependencies = {
    express: {
      Router: () => router
    },

    "../database/db": {
      query() {
        throw new Error("Unexpected DB access");
      }
    },

    "../services/bedsheetCatalogue":
      require("../services/bedsheetCatalogue"),

    "../services/bedsheetPaymentMode": {
      getBedsheetPaymentMode: () =>
        getBedsheetPaymentMode(env)
    },

    stripe() {
      stripeConstructed = true;
      return {
        paymentIntents: {}
      };
    }
  };

  const factory = vm.runInNewContext(
    `(function(require,module,exports,process,Buffer){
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
      if (!(name in dependencies)) {
        throw new Error(
          `Unexpected import ${name}`
        );
      }

      return dependencies[name];
    },
    module,
    module.exports,
    { env },
    Buffer
  );

  return {
    router,
    routes,
    middleware,
    stripeConstructed
  };
}

test("production checkout stays disabled", () => {
  const fixture = loadPaymentRoute({
    NODE_ENV: "production",
    YEARBE_BEDSHEET_LIVE_ENABLED: "1",
    STRIPE_SECRET_KEY: "sk_live_fake",
    STRIPE_WEBHOOK_SECRET: "whsec_fake"
  });

  assert.equal(fixture.stripeConstructed, false);

  const res = {
    code: 200,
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

  fixture.middleware[0](
    {},
    res,
    () => {
      throw new Error("Should fail closed");
    }
  );

  assert.equal(res.code, 503);
  assert.equal(res.body.success, false);
});

test("test-mode quote for one of each is £21.98", () => {
  const fixture = loadPaymentRoute({
    NODE_ENV: "development",
    STRIPE_SECRET_KEY: "sk_test_fake",
    STRIPE_WEBHOOK_SECRET: "whsec_fake"
  });

  assert.equal(fixture.stripeConstructed, true);

  const res = {
    code: 200,
    json(body) {
      this.body = body;
      return this;
    },
    status(code) {
      this.code = code;
      return this;
    }
  };

  fixture.routes.get("/quote")(
    {
      body: {
        cart: [
          single(),
          double()
        ]
      }
    },
    res
  );

  assert.equal(res.body.success, true);
  assert.equal(res.body.amount, 2198);
  assert.equal(res.body.totalGBP, "21.98");
});
