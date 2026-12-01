
"use strict";

const pool = require("../database/db");
const { getBedsheetPaymentMode } = require("./bedsheetPaymentMode");
const { commitVerifiedBedsheetPayment } = require("./bedsheetStock");
const { releaseCanceledBedsheetReservation } = require("./bedsheetStockRelease");

const CANCELABLE = new Set([
  "requires_payment_method",
  "requires_confirmation",
  "requires_action"
]);

// Stripe processing and requires_capture are not auto-canceled here.
// Processing may still succeed; requires_capture needs human review.
function validateStripeMatch(intent, order, mode) {
  return Boolean(
    intent && intent.id === order.stripe_payment_intent_id &&
    intent.livemode === mode.expectedLivemode &&
    intent.currency === "gbp" &&
    intent.amount === order.amount_pence &&
    intent.metadata?.source === "yearbe_bedsheets" &&
    intent.metadata?.checkout_id === order.checkout_id
  );
}

async function reconcileAbandonedBedsheets({ stripe, apply = false, hours = 30, limit = 20 }) {
  const mode = getBedsheetPaymentMode();

  if (!mode.enabled || !stripe || !stripe.paymentIntents ||
      !Number.isInteger(hours) || hours < 24 || hours > 720 ||
      !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Bedsheet abandonment review configuration is invalid or payments are disabled");
  }

  const selected = await pool.query(`
    SELECT o.checkout_id, o.stripe_payment_intent_id,
           o.amount_pence, r.created_at AS reserved_at
    FROM yearbe_bedsheet_stock_reservations r
    JOIN yearbe_bedsheet_orders o ON o.checkout_id = r.checkout_id
    WHERE r.status = 'reserved'
      AND o.status = 'pending'
      AND r.created_at < NOW() - ($1::int * INTERVAL '1 hour')
    ORDER BY r.created_at, o.checkout_id
    LIMIT $2
  `, [hours, limit]);

  const results = [];

  for (const order of selected.rows) {
    const row = { checkoutId: order.checkout_id, action: "review_required" };
    results.push(row);

    // Crucial: an absent DB reference might mean Stripe created the intent
    // but the server lost its connection before storing the ID. Never
    // release such stock automatically, even after 24h or longer.
    if (!order.stripe_payment_intent_id) {
      row.reason = "No stored PaymentIntent; reconcile Stripe manually";
      continue;
    }

    try {
      let intent = await stripe.paymentIntents.retrieve(
        order.stripe_payment_intent_id
      );

      if (!validateStripeMatch(intent, order, mode)) {
        row.reason = "Stripe intent identity, amount, currency or mode mismatch";
        continue;
      }

      if (intent.status === "succeeded") {
        if (intent.amount_received !== order.amount_pence) {
          row.reason = "Succeeded payment amount mismatch";
          continue;
        }
        if (apply) {
          await commitVerifiedBedsheetPayment(intent);
        }
        row.action = apply ? "paid_committed" : "would_commit_paid";
        continue;
      }

      if (intent.status === "canceled") {
        if (intent.amount_received !== 0) {
          row.reason = "Canceled payment has nonzero captured amount";
          continue;
        }
        if (apply) {
          await releaseCanceledBedsheetReservation(intent);
        }
        row.action = apply ? "stock_released" : "would_release_canceled";
        continue;
      }

      if (!CANCELABLE.has(intent.status)) {
        row.reason = `Stripe status ${intent.status} needs manual review`;
        continue;
      }

      if (!apply) {
        row.action = "would_cancel_then_release";
        continue;
      }

      try {
        intent = await stripe.paymentIntents.cancel(
          order.stripe_payment_intent_id,
          { cancellation_reason: "abandoned" }
        );
      } catch (cancelError) {
        // The customer may have paid during the cancellation attempt.
        // Re-read Stripe and only act on a proven terminal status.
        intent = await stripe.paymentIntents.retrieve(
          order.stripe_payment_intent_id
        );
      }

      if (!validateStripeMatch(intent, order, mode)) {
        row.reason = "Intent changed during cancellation";
        continue;
      }

      if (intent.status === "canceled" && intent.amount_received === 0) {
        await releaseCanceledBedsheetReservation(intent);
        row.action = "stock_released";
      } else if (
        intent.status === "succeeded" &&
        intent.amount_received === order.amount_pence
      ) {
        await commitVerifiedBedsheetPayment(intent);
        row.action = "paid_committed";
      } else {
        row.reason = `Payment state ${intent.status} was not safely terminal`;
      }
    } catch (error) {
      row.action = "review_required";
      row.reason = error.message;
    }
  }

  return results;
}

module.exports = {
  CANCELABLE,
  validateStripeMatch,
  reconcileAbandonedBedsheets
};
