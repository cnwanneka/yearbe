
"use strict";

// Save as: scripts/testBedsheetPostgresConcurrency.js
// Run: node scripts/testBedsheetPostgresConcurrency.js
// Real PostgreSQL row-locking tests; Stripe objects are SIMULATED.
// Only the dedicated local yearbe_concurrency_test database is touched.

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

require("dotenv").config();

const TEST_DB = "yearbe_concurrency_test";
const SINGLE = "White Fitted Single Bedsheet";
const DOUBLE = "White Fitted Double Bedsheet";

// Fail closed before any project database module is loaded.
if (
  process.env.NODE_ENV === "production" ||
  process.env.YEARBE_DATA_ENV === "live" ||
  process.env.DB_NAME === "yearbe_live" ||
  !["localhost", "127.0.0.1", "::1"].includes(
    process.env.DB_HOST || "localhost"
  ) ||
  !String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")
) {
  throw new Error(
    "This test needs a local development database and a Stripe TEST key."
  );
}

// Force the isolated database without editing .env.
process.env.NODE_ENV = "development";
process.env.DB_NAME = TEST_DB;
process.env.YEARBE_DATA_ENV = "test";

const pool = require("../database/db");

const {
  quoteBedsheetBasket
} = require("../services/bedsheetCatalogue");

const {
  reserveBedsheetStock,
  commitVerifiedBedsheetPayment
} = require("../services/bedsheetStock");

const {
  releaseCanceledBedsheetReservation
} = require("../services/bedsheetStockRelease");

const delay = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function makeBasket(single = 0, double = 0) {
  const cart = [];

  if (single) {
    cart.push({
      title: SINGLE,
      quantity: single,
      source: "yearbe"
    });
  }

  if (double) {
    cart.push({
      title: DOUBLE,
      quantity: double,
      source: "yearbe"
    });
  }

  return quoteBedsheetBasket(cart);
}

async function createOrder(quote) {
  const id = randomUUID();

  await pool.query(`
    INSERT INTO yearbe_bedsheet_orders
      (checkout_id, cart, delivery_details, amount_pence)
    VALUES ($1, $2::jsonb, $3::jsonb, $4)
  `, [
    id,
    JSON.stringify(quote.items),
    JSON.stringify({
      testOnly: true,
      contact: "postgres-test@example.invalid"
    }),
    quote.amountPence
  ]);

  return id;
}

// This does NOT contact Stripe.
function fakeIntent(checkoutId, amount, status) {
  return {
    id: `pi_simulated_${checkoutId.replace(/-/g, "")}`,
    status,
    livemode: false,
    currency: "gbp",
    amount,
    amount_received:
      status === "succeeded" ? amount : 0,
    metadata: {
      checkout_id: checkoutId,
      source: "yearbe_bedsheets"
    }
  };
}

async function linkSimulatedIntent(intent) {
  const updated = await pool.query(`
    UPDATE yearbe_bedsheet_orders
    SET stripe_payment_intent_id = $2
    WHERE checkout_id = $1 AND status = 'pending'
    RETURNING checkout_id
  `, [
    intent.metadata.checkout_id,
    intent.id
  ]);

  assert.equal(updated.rowCount, 1);
}

async function stockOf(title) {
  const result = await pool.query(`
    SELECT available, reserved, sold
    FROM yearbe_bedsheet_stock
    WHERE product_title = $1
  `, [title]);

  assert.equal(result.rowCount, 1);
  return result.rows[0];
}

async function expectStock(
  title,
  available,
  reserved,
  sold
) {
  assert.deepEqual(
    await stockOf(title),
    { available, reserved, sold },
    `Incorrect stock for ${title}`
  );
}

async function reservationCount() {
  const result = await pool.query(`
    SELECT COUNT(*)::int AS count
    FROM yearbe_bedsheet_stock_reservations
  `);

  return result.rows[0].count;
}

async function assertSafeDatabase() {
  const identity = await pool.query(`
    SELECT
      current_database() AS database,
      current_schema() AS schema_name
  `);

  assert.equal(
    identity.rows[0].database,
    TEST_DB
  );

  assert.equal(
    identity.rows[0].schema_name,
    "public"
  );

  // Require the migrations to exist.
  const required = [
    "yearbe_bedsheet_orders",
    "yearbe_bedsheet_stock",
    "yearbe_bedsheet_stock_reservations"
  ];

  for (const name of required) {
    const result = await pool.query(
      "SELECT to_regclass($1) AS table_name",
      [`public.${name}`]
    );

    if (!result.rows[0].table_name) {
      throw new Error(
        `Missing ${name}. Apply all three SQL migrations to ${TEST_DB}.`
      );
    }
  }

  // Never overwrite existing data.
  const count = await pool.query(`
    SELECT
      (
        SELECT COUNT(*)::int
        FROM yearbe_bedsheet_orders
      ) AS orders,
      (
        SELECT COUNT(*)::int
        FROM yearbe_bedsheet_stock_reservations
      ) AS holds
  `);

  const { orders, holds } = count.rows[0];

  if (orders !== 0 || holds !== 0) {
    throw new Error(
      `${TEST_DB} is not empty: ${orders} orders, ` +
      `${holds} reservations. Review this database first.`
    );
  }

  const stock = await pool.query(`
    SELECT product_title, available, reserved, sold
    FROM yearbe_bedsheet_stock
    ORDER BY product_title
  `);

  if (
    stock.rowCount !== 2 ||
    !stock.rows.some(row => row.product_title === SINGLE) ||
    !stock.rows.some(row => row.product_title === DOUBLE) ||
    stock.rows.some(row =>
      row.available !== 0 ||
      row.reserved !== 0 ||
      row.sold !== 0
    )
  ) {
    throw new Error(
      `${TEST_DB} must contain two products with zero stock.`
    );
  }
}

// Operates only on the dedicated disposable test database.
async function resetFixture(
  singleAvailable = 0,
  doubleAvailable = 0
) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(`
      DELETE FROM yearbe_bedsheet_stock_reservations
    `);

    await client.query(`
      DELETE FROM yearbe_bedsheet_orders
    `);

    const updated = await client.query(`
      UPDATE yearbe_bedsheet_stock
      SET
        available = CASE product_title
          WHEN $1 THEN $2::int
          WHEN $3 THEN $4::int
        END,
        reserved = 0,
        sold = 0,
        updated_at = NOW()
      WHERE product_title IN ($1, $3)
    `, [
      SINGLE,
      singleAvailable,
      DOUBLE,
      doubleAvailable
    ]);

    assert.equal(updated.rowCount, 2);

    await client.query("COMMIT");

  } catch (error) {
    await client.query("ROLLBACK");
    throw error;

  } finally {
    client.release();
  }
}

// Force competing requests to encounter an actual
// PostgreSQL row lock.
async function reserveRace(
  checkouts,
  items,
  lockedTitle
) {
  const blocker = await pool.connect();
  let locked = false;

  try {
    await blocker.query("BEGIN");
    locked = true;

    const result = await blocker.query(`
      SELECT product_title
      FROM yearbe_bedsheet_stock
      WHERE product_title = $1
      FOR UPDATE
    `, [lockedTitle]);

    assert.equal(result.rowCount, 1);

    const outcomes = Promise.allSettled(
      checkouts.map(checkoutId =>
        reserveBedsheetStock({
          checkoutId,
          items
        })
      )
    );

    await delay(200);

    // Release the blocker so the two checkouts
    // compete for the stock.
    await blocker.query("COMMIT");
    locked = false;

    return await outcomes;

  } finally {
    if (locked) {
      await blocker.query("ROLLBACK");
    }

    blocker.release();
  }
}

function assertOneWinner(outcomes) {
  const successful = outcomes
    .map((item, index) => ({
      item,
      index
    }))
    .filter(entry =>
      entry.item.status === "fulfilled"
    );

  const failures = outcomes.filter(
    item => item.status === "rejected"
  );

  assert.equal(
    successful.length,
    1,
    "Exactly one checkout must reserve stock"
  );

  assert.equal(
    failures.length,
    1,
    "The other checkout must be rejected"
  );

  assert.match(
    String(failures[0].reason?.message),
    /out of stock/i
  );

  return successful[0].index;
}

async function check(label, fn) {
  await fn();
  console.log(`PASS: ${label}`);
}

async function main() {
  console.log(
    `ISOLATED POSTGRESQL TEST: ${TEST_DB}`
  );

  console.log(
    "SIMULATED Stripe results only. No Stripe API calls.\n"
  );

  await assertSafeDatabase();

  const singleQuote = makeBasket(1, 0);
  const doubleQuote = makeBasket(0, 1);
  const mixedQuote = makeBasket(1, 1);

  assert.equal(singleQuote.amountPence, 999);
  assert.equal(doubleQuote.amountPence, 1199);
  assert.equal(mixedQuote.amountPence, 2198);

  let winnerId;
  let loserId;

  // TEST 1
  await check(
    "two customers cannot reserve the last single twice",
    async () => {
      await resetFixture(1, 0);

      const ids = [
        await createOrder(singleQuote),
        await createOrder(singleQuote)
      ];

      const outcomes = await reserveRace(
        ids,
        singleQuote.items,
        SINGLE
      );

      const winnerIndex = assertOneWinner(outcomes);

      winnerId = ids[winnerIndex];
      loserId = ids[1 - winnerIndex];

      await expectStock(SINGLE, 0, 1, 0);
      assert.equal(await reservationCount(), 1);
    }
  );

  // TEST 2
  await check(
    "simulated payment commits inventory exactly once",
    async () => {
      const paidIntent = fakeIntent(
        winnerId,
        999,
        "succeeded"
      );

      await linkSimulatedIntent(paidIntent);

      const first =
        await commitVerifiedBedsheetPayment(
          paidIntent
        );

      const repeat =
        await commitVerifiedBedsheetPayment(
          paidIntent
        );

      assert.equal(first.reused, false);
      assert.equal(repeat.reused, true);

      await expectStock(SINGLE, 0, 0, 1);
    }
  );

  // TEST 3
  await check(
    "an unreserved checkout cannot be marked paid",
    async () => {
      const intent = fakeIntent(
        loserId,
        999,
        "succeeded"
      );

      await linkSimulatedIntent(intent);

      await assert.rejects(
        commitVerifiedBedsheetPayment(intent),
        /no stock reservation/i
      );

      await expectStock(SINGLE, 0, 0, 1);
    }
  );

  // TEST 4
  await check(
    "simulated cancellation releases stock once",
    async () => {
      await resetFixture(0, 1);

      const id = await createOrder(doubleQuote);

      await reserveBedsheetStock({
        checkoutId: id,
        items: doubleQuote.items
      });

      const canceled = fakeIntent(
        id,
        1199,
        "canceled"
      );

      await linkSimulatedIntent(canceled);

      const first =
        await releaseCanceledBedsheetReservation(
          canceled
        );

      const repeat =
        await releaseCanceledBedsheetReservation(
          canceled
        );

      assert.equal(first.reused, false);
      assert.equal(repeat.reused, true);

      await expectStock(DOUBLE, 1, 0, 0);

      const status = await pool.query(
        `SELECT status FROM yearbe_bedsheet_orders
         WHERE checkout_id = $1`,
        [id]
      );

      assert.equal(
        status.rows[0].status,
        "abandoned"
      );
    }
  );

  // TEST 5
  await check(
    "an uncertain payment cannot release stock",
    async () => {
      await resetFixture(0, 1);

      const id = await createOrder(doubleQuote);

      await reserveBedsheetStock({
        checkoutId: id,
        items: doubleQuote.items
      });

      const processing = fakeIntent(
        id,
        1199,
        "processing"
      );

      await linkSimulatedIntent(processing);

      await assert.rejects(
        releaseCanceledBedsheetReservation(
          processing
        ),
        /verification failed/i
      );

      await expectStock(DOUBLE, 0, 1, 0);

      // Complete the simulated terminal cancellation.
      await releaseCanceledBedsheetReservation(
        fakeIntent(id, 1199, "canceled")
      );

      await expectStock(DOUBLE, 1, 0, 0);
    }
  );

  // TEST 6
  await check(
    "simultaneous retries for one checkout reserve once",
    async () => {
      await resetFixture(0, 1);

      const id = await createOrder(doubleQuote);

      const outcomes = await reserveRace(
        [id, id],
        doubleQuote.items,
        DOUBLE
      );

      assert.ok(
        outcomes.every(
          result => result.status === "fulfilled"
        )
      );

      assert.deepEqual(
        outcomes
          .map(result => result.value.reused)
          .sort(),
        [false, true]
      );

      await expectStock(DOUBLE, 0, 1, 0);
      assert.equal(await reservationCount(), 1);
    }
  );

  // TEST 7
  await check(
    "an unavailable size prevents partial reservations",
    async () => {
      await resetFixture(0, 1);

      const id = await createOrder(mixedQuote);

      await assert.rejects(
        reserveBedsheetStock({
          checkoutId: id,
          items: mixedQuote.items
        }),
        /out of stock/i
      );

      await expectStock(SINGLE, 0, 0, 0);
      await expectStock(DOUBLE, 1, 0, 0);

      assert.equal(await reservationCount(), 0);
    }
  );

  // TEST 8
  await check(
    "two mixed baskets cannot double-reserve the last pair",
    async () => {
      await resetFixture(1, 1);

      const ids = [
        await createOrder(mixedQuote),
        await createOrder(mixedQuote)
      ];

      const outcomes = await reserveRace(
        ids,
        mixedQuote.items,
        DOUBLE
      );

      assertOneWinner(outcomes);

      await expectStock(SINGLE, 0, 1, 0);
      await expectStock(DOUBLE, 0, 1, 0);

      assert.equal(await reservationCount(), 1);
    }
  );

  // Leave the disposable test database empty.
  await resetFixture(0, 0);
  await assertSafeDatabase();

  console.log(
    "\nALL 8 REAL POSTGRESQL SCENARIOS PASSED."
  );

  console.log(
    "Disposable test database reset to zero stock and no orders."
  );

  console.log(
    "Development and production inventory were never accessed."
  );
}

main()
  .catch(error => {
    console.error(
      "POSTGRESQL TEST FAILED:",
      error.message
    );

    console.error(
      `Test records may remain in ${TEST_DB}. ` +
      "Review the test database before rerunning."
    );

    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
