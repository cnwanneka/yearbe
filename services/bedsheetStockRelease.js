
"use strict";

const pool = require("../database/db");
const { normalizeLines, BedsheetStockError } = require("./bedsheetStock");
const { getBedsheetPaymentMode } = require("./bedsheetPaymentMode");

// Canceled is Stripe's terminal state: no further charges can be made.
// Unknown/missing intents and pending or succeeded payments MUST NOT use
// this function. It never refunds or changes an already-paid order.
function validateCanceledIntent(intent) {
  const mode = getBedsheetPaymentMode();
  const checkoutId = intent?.metadata?.checkout_id;
  if (
    !mode.enabled ||
    !intent || intent.status !== "canceled" ||
    intent.livemode !== mode.expectedLivemode ||
    intent.currency !== "gbp" ||
    !Number.isSafeInteger(intent.amount) || intent.amount <= 0 ||
    intent.amount_received !== 0 ||
    typeof intent.id !== "string" || !intent.id.startsWith("pi_") ||
    intent.metadata?.source !== "yearbe_bedsheets" ||
    typeof checkoutId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutId)
  ) {
    throw new BedsheetStockError("Canceled Stripe payment verification failed", 409);
  }
  return checkoutId.toLowerCase();
}

async function releaseCanceledBedsheetReservation(intent) {
  const checkoutId = validateCanceledIntent(intent);
  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL lock_timeout = '5s'");

    const orderResult = await client.query(`
      SELECT checkout_id, cart, status, amount_pence, stripe_payment_intent_id
      FROM yearbe_bedsheet_orders
      WHERE checkout_id = $1
      FOR UPDATE
    `, [checkoutId]);
    const order = orderResult.rows[0];

    if (!order || order.stripe_payment_intent_id !== intent.id ||
        order.amount_pence !== intent.amount) {
      throw new BedsheetStockError("Canceled payment does not match Yearbe order");
    }

    const reservationResult = await client.query(`
      SELECT status, items
      FROM yearbe_bedsheet_stock_reservations
      WHERE checkout_id = $1
      FOR UPDATE
    `, [checkoutId]);
    const reservation = reservationResult.rows[0];

    if (!reservation) {
      throw new BedsheetStockError("Checkout has no stock reservation");
    }

    if (order.status === "abandoned" && reservation.status === "released") {
      await client.query("COMMIT");
      transactionOpen = false;
      return { checkoutId, status: "released", reused: true };
    }

    if (order.status !== "pending" || reservation.status !== "reserved") {
      throw new BedsheetStockError("Checkout state requires manual payment review");
    }

    const orderLines = normalizeLines(order.cart);
    if (
      !Array.isArray(reservation.items) ||
      reservation.items.length !== orderLines.length ||
      orderLines.some((line, i) =>
        reservation.items[i]?.title !== line.title ||
        reservation.items[i]?.quantity !== line.quantity
      )
    ) {
      throw new BedsheetStockError("Reservation items do not match the original order");
    }

    // Every stock change and both status updates occur in one transaction.
    for (const line of orderLines) {
      const updated = await client.query(`
        UPDATE yearbe_bedsheet_stock
        SET reserved = reserved - $2,
            available = available + $2,
            updated_at = NOW()
        WHERE product_title = $1 AND reserved >= $2
        RETURNING product_title
      `, [line.title, line.quantity]);

      if (updated.rowCount !== 1) {
        throw new BedsheetStockError("Stock counters are inconsistent");
      }
    }

    const reservationUpdate = await client.query(`
      UPDATE yearbe_bedsheet_stock_reservations
      SET status = 'released', updated_at = NOW()
      WHERE checkout_id = $1 AND status = 'reserved'
      RETURNING checkout_id
    `, [checkoutId]);
    if (reservationUpdate.rowCount !== 1) {
      throw new BedsheetStockError("Unable to release reservation");
    }

    const orderUpdate = await client.query(`
      UPDATE yearbe_bedsheet_orders
      SET status = 'abandoned', abandoned_at = NOW()
      WHERE checkout_id = $1 AND status = 'pending'
      RETURNING checkout_id
    `, [checkoutId]);
    if (orderUpdate.rowCount !== 1) {
      throw new BedsheetStockError("Unable to mark canceled checkout abandoned");
    }

    await client.query("COMMIT");
    transactionOpen = false;
    return { checkoutId, status: "released", reused: false };
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Stock release rollback failed:", rollbackError.message);
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  validateCanceledIntent,
  releaseCanceledBedsheetReservation
};
