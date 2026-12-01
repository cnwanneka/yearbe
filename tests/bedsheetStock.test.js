
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const UUID = "12345678-1234-4123-8123-123456789abc";
const SINGLE = "White Fitted Single Bedsheet";
const DOUBLE = "White Fitted Double Bedsheet";

const cart = [
  { title: SINGLE, quantity: 2, unitPricePence: 999, price: "9.99" },
  { title: DOUBLE, quantity: 1, unitPricePence: 1199, price: "11.99" }
].sort((a, b) => a.title.localeCompare(b.title));

function fixture(available = [3, 2]) {
  const original = {
    order: {
      checkout_id: UUID,
      cart,
      status: "pending",
      amount_pence: 3197,
      stripe_payment_intent_id: "pi_test_123"
    },
    stock: {
      [SINGLE]: {
        available: available[0],
        reserved: 0,
        sold: 0
      },
      [DOUBLE]: {
        available: available[1],
        reserved: 0,
        sold: 0
      }
    },
    reservation: null
  };

  const state = structuredClone(original);
  let transactions = 0;
  let rollbacks = 0;
  let snapshot;

  function result(rows) {
    return { rows, rowCount: rows.length };
  }

  const client = {
    async query(sql, args = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();

      if (normalized === "BEGIN") {
        snapshot = structuredClone(state);
        transactions++;
        return result([]);
      }

      if (normalized === "COMMIT") {
        snapshot = null;
        return result([]);
      }

      if (normalized === "ROLLBACK") {
        Object.assign(state, structuredClone(snapshot));
        snapshot = null;
        rollbacks++;
        return result([]);
      }

      if (normalized.startsWith("SET LOCAL")) {
        return result([]);
      }

      if (normalized.includes("SELECT status, cart =")) {
        return result([{
          status: state.order.status,
          same_cart: JSON.stringify(state.order.cart) ===
            JSON.stringify(JSON.parse(args[1]))
        }]);
      }

      if (normalized.includes("SELECT status, items =")) {
        return result(state.reservation ? [{
          status: state.reservation.status,
          same_items:
            JSON.stringify(state.reservation.items) ===
            JSON.stringify(JSON.parse(args[1]))
        }] : []);
      }

      if (normalized.startsWith("SELECT product_title, available")) {
        return result(args[0].map(title => ({
          product_title: title,
          available: state.stock[title].available
        })));
      }

      if (normalized.startsWith(
        "UPDATE yearbe_bedsheet_stock SET available"
      )) {
        const stock = state.stock[args[0]];

        if (stock.available < args[1]) {
          return result([]);
        }

        stock.available -= args[1];
        stock.reserved += args[1];

        return result([{ product_title: args[0] }]);
      }

      if (normalized.startsWith(
        "INSERT INTO yearbe_bedsheet_stock_reservations"
      )) {
        state.reservation = {
          items: JSON.parse(args[1]),
          status: "reserved"
        };
        return result([]);
      }

      if (normalized.startsWith(
        "SELECT * FROM yearbe_bedsheet_orders"
      )) {
        return result([state.order]);
      }

      if (normalized.startsWith(
        "SELECT items, status FROM yearbe_bedsheet_stock_reservations"
      )) {
        return result(state.reservation ? [state.reservation] : []);
      }

      if (normalized.startsWith(
        "UPDATE yearbe_bedsheet_stock SET reserved"
      )) {
        const stock = state.stock[args[0]];

        if (stock.reserved < args[1]) {
          return result([]);
        }

        stock.reserved -= args[1];
        stock.sold += args[1];

        return result([{ product_title: args[0] }]);
      }

      if (normalized.startsWith(
        "UPDATE yearbe_bedsheet_stock_reservations SET status"
      )) {
        if (
          !state.reservation ||
          state.reservation.status !== "reserved"
        ) {
          return result([]);
        }

        state.reservation.status = "committed";
        return result([{ checkout_id: UUID }]);
      }

      if (normalized.startsWith(
        "UPDATE yearbe_bedsheet_orders SET status"
      )) {
        if (state.order.status !== "pending") {
          return result([]);
        }

        state.order.status = "paid";
        return result([{ checkout_id: UUID, status: "paid" }]);
      }

      throw new Error(
        `Unexpected SQL: ${normalized.slice(0, 90)}`
      );
    },

    release() {}
  };

  const source = fs.readFileSync(
    path.join(__dirname, "../services/bedsheetStock.js"),
    "utf8"
  );

  const module = { exports: {} };

  const dependencies = {
    "../database/db": {
      connect: async () => client
    },

    "./bedsheetCatalogue":
      require("../services/bedsheetCatalogue"),

    "./bedsheetPaymentMode": {
      getBedsheetPaymentMode: () => ({
        enabled: true,
        expectedLivemode: false
      })
    }
  };

  const compiled = vm.runInNewContext(
    "(function(require,module,exports){\n" + source + "\n})",
    {
      Object,
      Array,
      Set,
      Map,
      Number,
      String,
      JSON,
      RegExp,
      Date,
      Error,
      console
    }
  );

  compiled(
    id => {
      if (!(id in dependencies)) {
        throw new Error("Unexpected dependency: " + id);
      }

      return dependencies[id];
    },
    module,
    module.exports
  );

  return {
    ...module.exports,
    state,
    counters: () => ({
      transactions,
      rollbacks
    })
  };
}

function successfulIntent() {
  return {
    id: "pi_test_123",
    livemode: false,
    currency: "gbp",
    status: "succeeded",
    amount: 3197,
    amount_received: 3197,
    metadata: {
      checkout_id: UUID,
      source: "yearbe_bedsheets"
    }
  };
}

test("normalises lines and rejects forged item pricing", () => {
  const f = fixture();
  const lines = f.normalizeLines(cart);

  assert.equal(lines.length, 2);
  assert.equal(
    lines.reduce((sum, line) => sum + line.quantity, 0),
    3
  );

  assert.throws(() =>
    f.normalizeLines([{ ...cart[0], unitPricePence: 1 }])
  );

  assert.throws(() =>
    f.normalizeLines([cart[0], cart[0]])
  );
});

test("reserve uses available stock and is idempotent", async () => {
  const f = fixture();

  const first = await f.reserveBedsheetStock({
    checkoutId: UUID,
    items: cart
  });

  const second = await f.reserveBedsheetStock({
    checkoutId: UUID,
    items: cart
  });

  assert.equal(first.status, "reserved");
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(f.state.stock[SINGLE].available, 1);
  assert.equal(f.state.stock[SINGLE].reserved, 2);
  assert.equal(f.state.stock[DOUBLE].reserved, 1);
});

test("insufficient stock rolls back all changes", async () => {
  const f = fixture([1, 5]);

  await assert.rejects(
    f.reserveBedsheetStock({
      checkoutId: UUID,
      items: cart
    }),
    /out of stock/
  );

  assert.equal(f.state.stock[SINGLE].available, 1);
  assert.equal(f.state.stock[DOUBLE].available, 5);
  assert.equal(f.state.reservation, null);
  assert.equal(f.counters().rollbacks, 1);
});

test("successful verified payment commits held stock only once", async () => {
  const f = fixture();

  await f.reserveBedsheetStock({
    checkoutId: UUID,
    items: cart
  });

  const first = await f.commitVerifiedBedsheetPayment(
    successfulIntent()
  );

  const repeat = await f.commitVerifiedBedsheetPayment(
    successfulIntent()
  );

  assert.equal(first.reused, false);
  assert.equal(repeat.reused, true);
  assert.equal(f.state.order.status, "paid");
  assert.equal(f.state.reservation.status, "committed");
  assert.equal(f.state.stock[SINGLE].sold, 2);
  assert.equal(f.state.stock[DOUBLE].sold, 1);
  assert.equal(f.state.stock[SINGLE].reserved, 0);
});

test("unexpected payment ID is refused without altering stock", async () => {
  const f = fixture();

  await f.reserveBedsheetStock({
    checkoutId: UUID,
    items: cart
  });

  await assert.rejects(
    f.commitVerifiedBedsheetPayment({
      ...successfulIntent(),
      id: "pi_other"
    }),
    /mismatch/
  );

  assert.equal(f.state.order.status, "pending");
  assert.equal(f.state.stock[SINGLE].reserved, 2);
});

test("unreserved order can never be settled", async () => {
  const f = fixture();

  await assert.rejects(
    f.commitVerifiedBedsheetPayment(successfulIntent()),
    /no stock reservation/
  );

  assert.equal(f.state.order.status, "pending");
});
