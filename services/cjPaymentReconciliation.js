
"use strict";

const pool = require("../database/db");
const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

// Local development audit of DB-only test records.
// No Stripe/CJ calls, payment updates, payment authorisation or fulfilment.
function requirePreview() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")
  ) {
    throw new CheckoutSessionError(
      "CJ payment reconciliation is unavailable",
      503
    );
  }
}

function decimalPence(value) {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d*)\.\d{2}$/.test(value)
  ) {
    return null;
  }

  const amount = Number(value.replace(".", ""));

  return Number.isSafeInteger(amount) && amount > 0
    ? amount
    : null;
}

function assessRecords(checkout, records) {
  const issues = [];

  const expectedKey =
    `cj-db-lock-test-${checkout.checkout_id}-r${checkout.revision}`;

  if (records.length > 1) {
    issues.push(
      "Multiple payment records exist for this checkout."
    );
  }

  const summaries = records.map(record => {
    const looksLikeDbLockTest =
      record.checkout_revision === checkout.revision &&
      record.subtotal_pence === checkout.amount_pence &&
      record.amount_pence === checkout.amount_pence &&
      record.tax_pence === 0 &&
      record.currency === "GBP" &&
      record.tax_verified === false &&
      record.warehouse_inventory_verified === false &&
      record.idempotency_key === expectedKey &&
      record.stripe_payment_intent_id === null &&
      record.status === "prepared";

    if (!looksLikeDbLockTest) {
      issues.push(
        "A payment record does not match the approved DB-only test format; manual investigation is required."
      );
    }

    return {
      testRecordId: String(record.id),
      checkoutRevision: record.checkout_revision,
      recordedAmountPence: record.amount_pence,
      status: record.status,
      hasStripePaymentIntentReference:
        record.stripe_payment_intent_id !== null,
      dbLockTestOnly: looksLikeDbLockTest
    };
  });

  return { summaries, issues };
}

async function checkCJPaymentReconciliation(body = {}) {
  requirePreview();

  const { checkoutId, tokenHash } = getCheckoutAccess(body);
  const revision = body.checkoutRevision;

  if (
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    throw new CheckoutSessionError(
      "Valid checkout revision required",
      400
    );
  }

  const client = await pool.connect();
  let transactionOpen = false;

  try {
    // One consistent database snapshot for the checkout and its records.
    await client.query(
      "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
    );
    transactionOpen = true;

    await client.query(
      "SET LOCAL statement_timeout = '5s'"
    );

    const found = await client.query(`
      SELECT
        checkout_id,
        revision,
        status,
        preview_only,
        payment_allowed,
        currency,
        amount_pence,
        validation_snapshot,
        (expires_at > NOW()) AS not_expired
      FROM yearbe_cj_checkout_sessions
      WHERE checkout_id = $1
        AND access_token_hash = $2
    `, [checkoutId, tokenHash]);

    if (found.rowCount !== 1) {
      throw new CheckoutSessionError(
        "Checkout session not found",
        404
      );
    }

    const checkout = found.rows[0];
    const snapshot = checkout.validation_snapshot;

    if (
      checkout.revision !== revision ||
      checkout.preview_only !== true ||
      checkout.payment_allowed !== false ||
      checkout.currency !== "GBP" ||
      !Number.isSafeInteger(checkout.amount_pence) ||
      checkout.amount_pence <= 0 ||
      snapshot?.success !== true ||
      snapshot.validated !== true ||
      snapshot.previewOnly !== true ||
      snapshot.paymentAllowed !== false ||
      snapshot.currency !== "GBP" ||
      decimalPence(snapshot.totalGBP) !== checkout.amount_pence
    ) {
      throw new CheckoutSessionError(
        "Checkout revision or trusted amount is inconsistent",
        409
      );
    }

    // Inspect a bounded number of payment records.
    // Multiple records are always flagged for investigation.
    const foundRecords = await client.query(`
      SELECT
        id,
        checkout_revision,
        subtotal_pence,
        tax_pence,
        amount_pence,
        currency,
        tax_verified,
        warehouse_inventory_verified,
        stripe_payment_intent_id,
        idempotency_key,
        status
      FROM yearbe_cj_test_payments
      WHERE checkout_id = $1
      ORDER BY id ASC
      LIMIT 3
    `, [checkoutId]);

    const { summaries, issues } = assessRecords(
      checkout,
      foundRecords.rows
    );

    if (
      checkout.status !== "preview_validated" ||
      checkout.not_expired !== true
    ) {
      issues.push(
        "Checkout is expired or requires revalidation."
      );
    }

    const investigationRequired = issues.length > 0;

    await client.query("COMMIT");
    transactionOpen = false;

    return {
      success: true,
      mode: "cj_payment_record_reconciliation_preview",
      checkoutId: checkout.checkout_id,
      checkoutRevision: checkout.revision,
      currency: "GBP",
      trustedQuotedTotalPence: checkout.amount_pence,

      // At most three records are displayed.
      recordCount: summaries.length,
      recordsTruncated: summaries.length === 3,
      records: summaries,

      status: investigationRequired
        ? "investigation_required"
        : summaries.length === 0
          ? "no_payment_record"
          : "db_lock_test_only",

      investigationRequired,
      issues,

      blockers: [
        "Database-only test records are not proof of a Stripe payment.",
        "No final VAT, stock reservation or fulfilment approval is established.",
        "CJ Stripe PaymentIntents and supplier orders remain disabled."
      ],

      readOnly: true,
      previewOnly: true,
      paymentAllowed: false,
      readyForPayment: false,
      stripePaymentIntentCreatedByThisCheck: false,
      supplierOrderCreatedByThisCheck: false
    };

  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "CJ payment reconciliation rollback failed:",
          rollbackError.message
        );
      }
    }

    if (
      error.code === "55P03" ||
      error.code === "57014"
    ) {
      throw new CheckoutSessionError(
        "Payment review is busy; retry later",
        409
      );
    }

    throw error;

  } finally {
    client.release();
  }
}

module.exports = {
  checkCJPaymentReconciliation
};
