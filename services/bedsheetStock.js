
"use strict";

const pool = require("../database/db");
const { BED_SHEET_PRICES_PENCE } = require("./bedsheetCatalogue");
const { getBedsheetPaymentMode } = require("./bedsheetPaymentMode");

class BedsheetStockError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = "BedsheetStockError";
    this.status = status;
  }
}

function normalizeLines(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 2) {
    throw new BedsheetStockError("Invalid stock reservation items", 400);
  }

  const seen = new Set();
  const lines = [];

  for (const item of items) {
    if (
      !item ||
      typeof item.title !== "string" ||
      !Object.prototype.hasOwnProperty.call(BED_SHEET_PRICES_PENCE, item.title) ||
      seen.has(item.title) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 || item.quantity > 20 ||
      item.unitPricePence !== BED_SHEET_PRICES_PENCE[item.title]
    ) {
      throw new BedsheetStockError("Invalid stock reservation item", 400);
    }

    seen.add(item.title);
    lines.push({ title: item.title, quantity: item.quantity });
  }

  lines.sort((a, b) => a.title.localeCompare(b.title));
  return lines;
}

async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Bedsheet stock rollback failed:", rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

// Call AFTER creating a pending yearbe_bedsheet_orders row, but BEFORE
// creating a Stripe PaymentIntent. This function does not create payments.
// Holds deliberately do not expire automatically: cancel/reconcile the
// Stripe PaymentIntent before releasing stock to avoid overselling.
async function reserveBedsheetStock({ checkoutId, items }) {
  const lines = normalizeLines(items);

  if (typeof checkoutId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutId)) {
    throw new BedsheetStockError("Invalid checkout reference", 400);
  }

  return withTransaction(async client => {
    const orderResult = await client.query(`
      SELECT status, cart = $2::jsonb AS same_cart
      FROM yearbe_bedsheet_orders
      WHERE checkout_id = $1
      FOR UPDATE
    `, [checkoutId, JSON.stringify(items)]);

    const order = orderResult.rows[0];
    if (!order || order.same_cart !== true) {
      throw new BedsheetStockError("Checkout basket does not match stored order");
    }

    const existingResult = await client.query(`
      SELECT status, items = $2::jsonb AS same_items
      FROM yearbe_bedsheet_stock_reservations
      WHERE checkout_id = $1
      FOR UPDATE
    `, [checkoutId, JSON.stringify(lines)]);

    const existing = existingResult.rows[0];
    if (existing) {
      if (!existing.same_items) {
        throw new BedsheetStockError("Stock reservation does not match checkout");
      }
      if (existing.status === "reserved" && order.status === "pending") {
        return { status: "reserved", reused: true };
      }
      if (existing.status === "committed" && order.status === "paid") {
        return { status: "committed", reused: true };
      }
      throw new BedsheetStockError("Checkout reservation requires review");
    }

    if (order.status !== "pending") {
      throw new BedsheetStockError("Only pending orders can reserve stock");
    }

    const titles = lines.map(item => item.title);
    const stockResult = await client.query(`
      SELECT product_title, available
      FROM yearbe_bedsheet_stock
      WHERE product_title = ANY($1::text[])
      ORDER BY product_title
      FOR UPDATE
    `, [titles]);

    if (stockResult.rowCount !== lines.length) {
      throw new BedsheetStockError("Bedsheet stock has not been configured");
    }

    const byTitle = new Map(
      stockResult.rows.map(row => [row.product_title, Number(row.available)])
    );

    for (const item of lines) {
      if (!Number.isSafeInteger(byTitle.get(item.title)) ||
          byTitle.get(item.title) < item.quantity) {
        throw new BedsheetStockError(`${item.title} is out of stock`);
      }
    }

    for (const item of lines) {
      const updated = await client.query(`
        UPDATE yearbe_bedsheet_stock
        SET available = available - $2,
            reserved = reserved + $2,
            updated_at = NOW()
        WHERE product_title = $1 AND available >= $2
        RETURNING product_title
      `, [item.title, item.quantity]);

      if (updated.rowCount !== 1) {
        throw new BedsheetStockError("Available stock changed; please retry");
      }
    }

    await client.query(`
      INSERT INTO yearbe_bedsheet_stock_reservations
        (checkout_id, items, status)
      VALUES ($1, $2::jsonb, 'reserved')
    `, [checkoutId, JSON.stringify(lines)]);

    return { status: "reserved", reused: false };
  });
}

// Only pass a Stripe PaymentIntent retrieved/verified by the server.
// The order, reservation and stock counters update in ONE transaction.
// Never call with a browser-supplied "paid" flag.
async function commitVerifiedBedsheetPayment(intent) {
  const mode = getBedsheetPaymentMode();

  if (!mode.enabled || !intent ||
      intent.status !== "succeeded" ||
      intent.livemode !== mode.expectedLivemode ||
      intent.currency !== "gbp" ||
      !Number.isSafeInteger(intent.amount) || intent.amount <= 0 ||
      intent.amount_received !== intent.amount ||
      typeof intent.id !== "string" ||
      intent.metadata?.source !== "yearbe_bedsheets") {
    throw new BedsheetStockError("Stripe payment is not verified", 400);
  }

  const checkoutId = intent.metadata?.checkout_id;

  if (typeof checkoutId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutId)) {
    throw new BedsheetStockError("Invalid payment checkout reference", 400);
  }

  return withTransaction(async client => {
    const orderResult = await client.query(`
      SELECT * FROM yearbe_bedsheet_orders
      WHERE checkout_id = $1 FOR UPDATE
    `, [checkoutId]);

    const order = orderResult.rows[0];

    if (!order ||
        order.stripe_payment_intent_id !== intent.id ||
        order.amount_pence !== intent.amount) {
      throw new BedsheetStockError("Stripe payment/order mismatch");
    }

    const reservationResult = await client.query(`
      SELECT items, status
      FROM yearbe_bedsheet_stock_reservations
      WHERE checkout_id = $1 FOR UPDATE
    `, [checkoutId]);

    const reservation = reservationResult.rows[0];

    if (!reservation) {
      throw new BedsheetStockError("Paid order has no stock reservation");
    }

    if (order.status === "paid" && reservation.status === "committed") {
      return { status: "paid", reused: true };
    }

    if (order.status !== "pending" || reservation.status !== "reserved") {
      throw new BedsheetStockError("Stock/payment state requires investigation");
    }

    const lines = normalizeLines(order.cart);

    if (!Array.isArray(reservation.items) ||
        reservation.items.length !== lines.length ||
        lines.some((line, index) =>
          reservation.items[index]?.title !== line.title ||
          reservation.items[index]?.quantity !== line.quantity
        )) {
      throw new BedsheetStockError("Reserved items do not match paid order");
    }

    for (const item of lines) {
      const updated = await client.query(`
        UPDATE yearbe_bedsheet_stock
        SET reserved = reserved - $2,
            sold = sold + $2,
            updated_at = NOW()
        WHERE product_title = $1 AND reserved >= $2
        RETURNING product_title
      `, [item.title, item.quantity]);

      if (updated.rowCount !== 1) {
        throw new BedsheetStockError("Reserved inventory is inconsistent");
      }
    }

    const committed = await client.query(`
      UPDATE yearbe_bedsheet_stock_reservations
      SET status = 'committed', updated_at = NOW()
      WHERE checkout_id = $1 AND status = 'reserved'
      RETURNING checkout_id
    `, [checkoutId]);

    if (committed.rowCount !== 1) {
      throw new BedsheetStockError("Unable to commit stock reservation");
    }

    const paidResult = await client.query(`
      UPDATE yearbe_bedsheet_orders
      SET status = 'paid', paid_at = COALESCE(paid_at, NOW()),
          confirmation_email_status = CASE
            WHEN confirmation_email_status IS NULL THEN 'pending'
            ELSE confirmation_email_status
          END
      WHERE checkout_id = $1 AND status = 'pending'
      RETURNING checkout_id, status
    `, [checkoutId]);

    if (paidResult.rowCount !== 1) {
      throw new BedsheetStockError("Unable to record paid order");
    }

    return { status: "paid", reused: false };
  });
}

module.exports = {
  BedsheetStockError,
  normalizeLines,
  reserveBedsheetStock,
  commitVerifiedBedsheetPayment
};
