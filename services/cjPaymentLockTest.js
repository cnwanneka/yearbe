
const pool = require("../database/db");

const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

// This service is for DB-only security testing.
// It never calls Stripe or CJ fulfilment APIs.

function ensureLockTestMode() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "")
      .startsWith("sk_test_")
  ) {
    throw new CheckoutSessionError(
      "CJ payment locking test is unavailable",
      503
    );
  }
}

function lockTestKey(checkoutId, revision) {
  return `cj-db-lock-test-${checkoutId}-r${revision}`;
}

// Authenticate and lock the checkout row.
// All operations use the same PostgreSQL transaction.
async function withLockedCheckout(body, operation) {
  ensureLockTestMode();

  const { checkoutId, tokenHash } =
    getCheckoutAccess(body);

  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    await client.query(
      "SET LOCAL lock_timeout = '5s'"
    );

    const result = await client.query(`
      SELECT
        checkout_id,
        revision,
        amount_pence,
        currency,
        status,
        preview_only,
        payment_allowed,
        validation_snapshot,
        expires_at

      FROM yearbe_cj_checkout_sessions

      WHERE checkout_id = $1
        AND access_token_hash = $2

      FOR UPDATE
    `, [
      checkoutId,
      tokenHash
    ]);

    if (result.rowCount !== 1) {
      throw new CheckoutSessionError(
        "Checkout session not found",
        404
      );
    }

    const checkout = result.rows[0];

    const response = await operation(
      client,
      checkout,
      body
    );

    await client.query("COMMIT");
    transactionOpen = false;

    return response;

  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "CJ lock-test rollback failed:",
          rollbackError.message
        );
      }
    }

    if (error.code === "55P03") {
      throw new CheckoutSessionError(
        "Checkout is busy. Please retry.",
        409
      );
    }

    throw error;

  } finally {
    client.release();
  }
}

function verifyCheckoutForTest(checkout, body) {
  if (
    !Number.isInteger(body.checkoutRevision) ||
    body.checkoutRevision !== checkout.revision
  ) {
    throw new CheckoutSessionError(
      "Checkout revision has changed",
      409
    );
  }

  const snapshot =
    checkout.validation_snapshot;

  if (
    checkout.status !== "preview_validated" ||
    checkout.preview_only !== true ||
    checkout.payment_allowed !== false ||
    checkout.currency !== "GBP" ||
    !Number.isSafeInteger(checkout.amount_pence) ||
    checkout.amount_pence <= 0 ||
    new Date(checkout.expires_at).getTime()
      <= Date.now()
  ) {
    throw new CheckoutSessionError(
      "Checkout is not eligible for locking test",
      409
    );
  }

  const validatedTotal =
    snapshot?.totalGBP;

  const snapshotPence =
    typeof validatedTotal === "string" &&
    /^\d+\.\d{2}$/.test(validatedTotal)
      ? Number(validatedTotal.replace(".", ""))
      : NaN;

  if (
    snapshot?.success !== true ||
    snapshot.validated !== true ||
    snapshot.previewOnly !== true ||
    snapshot.paymentAllowed !== false ||
    snapshot.currency !== "GBP" ||
    !Number.isSafeInteger(snapshotPence) ||
    snapshotPence !== checkout.amount_pence
  ) {
    throw new CheckoutSessionError(
      "Trusted checkout validation mismatch",
      409
    );
  }
}

// Create an atomic, DB-only locking test record.
//
// This does NOT mean the checkout is payable.
// Taxes and warehouse stock remain unverified.
async function createCJPaymentLockTest(body) {
  return withLockedCheckout(
    body,
    async (client, checkout) => {
      verifyCheckoutForTest(checkout, body);

      const idempotencyKey = lockTestKey(
        checkout.checkout_id,
        checkout.revision
      );

      // A payment-related record locks further
      // supplier revalidation of this checkout.
      const existing = await client.query(`
        SELECT
          id,
          checkout_revision,
          amount_pence,
          idempotency_key,
          stripe_payment_intent_id,
          status,
          tax_verified,
          warehouse_inventory_verified

        FROM yearbe_cj_test_payments

        WHERE checkout_id = $1

        ORDER BY id
        FOR UPDATE
      `, [checkout.checkout_id]);

      if (existing.rowCount > 0) {
        if (existing.rowCount !== 1) {
          throw new CheckoutSessionError(
            "Checkout has payment records requiring review",
            409
          );
        }

        const record = existing.rows[0];

        const sameTest =
          record.idempotency_key === idempotencyKey &&
          record.checkout_revision ===
            checkout.revision &&
          record.amount_pence ===
            checkout.amount_pence &&
          record.status === "prepared" &&
          record.stripe_payment_intent_id === null &&
          record.tax_verified === false &&
          record.warehouse_inventory_verified === false;

        if (!sameTest) {
          throw new CheckoutSessionError(
            "Checkout has a payment record requiring review",
            409
          );
        }

        return {
          success: true,
          mode: "database_lock_test",
          testRecordId: record.id,
          checkoutId: checkout.checkout_id,
          checkoutRevision: checkout.revision,
          amountPence: checkout.amount_pence,
          currency: "GBP",
          idempotent: true,
          previewOnly: true,
          paymentAllowed: false,
          taxVerified: false,
          warehouseInventoryVerified: false,
          stripePaymentIntentCreated: false,
          supplierOrderCreated: false
        };
      }

      // The trusted amount comes exclusively
      // from the locked PostgreSQL checkout.
      const inserted = await client.query(`
        INSERT INTO yearbe_cj_test_payments (
          checkout_id,
          checkout_revision,
          subtotal_pence,
          tax_pence,
          amount_pence,
          currency,
          tax_verified,
          warehouse_inventory_verified,
          idempotency_key,
          status
        )

        VALUES (
          $1, $2, $3, 0, $3, 'GBP',
          FALSE, FALSE, $4, 'prepared'
        )

        ON CONFLICT (
          checkout_id,
          checkout_revision
        ) DO NOTHING

        RETURNING id
      `, [
        checkout.checkout_id,
        checkout.revision,
        checkout.amount_pence,
        idempotencyKey
      ]);

      if (inserted.rowCount !== 1) {
        throw new CheckoutSessionError(
          "Checkout payment record changed concurrently",
          409
        );
      }

      console.log(
        "CJ DB-only payment lock test created:",
        checkout.checkout_id
      );

      return {
        success: true,
        mode: "database_lock_test",
        testRecordId: inserted.rows[0].id,
        checkoutId: checkout.checkout_id,
        checkoutRevision: checkout.revision,
        amountPence: checkout.amount_pence,
        currency: "GBP",
        idempotent: false,
        previewOnly: true,
        paymentAllowed: false,
        taxVerified: false,
        warehouseInventoryVerified: false,
        stripePaymentIntentCreated: false,
        supplierOrderCreated: false
      };
    }
  );
}

// Delete only this service's DB-only test record.
// A record linked to Stripe is never deleted here.
async function discardCJPaymentLockTest(body) {
  return withLockedCheckout(
    body,
    async (client, checkout) => {
      const existing = await client.query(`
        SELECT
          id,
          checkout_revision,
          idempotency_key,
          stripe_payment_intent_id,
          status,
          tax_verified,
          warehouse_inventory_verified

        FROM yearbe_cj_test_payments

        WHERE checkout_id = $1

        FOR UPDATE
      `, [checkout.checkout_id]);

      if (existing.rowCount === 0) {
        throw new CheckoutSessionError(
          "DB-only test record not found",
          404
        );
      }

      if (existing.rowCount !== 1) {
        throw new CheckoutSessionError(
          "Payment records require review",
          409
        );
      }

      const record = existing.rows[0];

      const safeToDiscard =
        record.idempotency_key === lockTestKey(
          checkout.checkout_id,
          record.checkout_revision
        ) &&
        record.stripe_payment_intent_id === null &&
        record.status === "prepared" &&
        record.tax_verified === false &&
        record.warehouse_inventory_verified === false;

      if (!safeToDiscard) {
        throw new CheckoutSessionError(
          "Payment record cannot be discarded",
          409
        );
      }

      const deleted = await client.query(`
        DELETE FROM yearbe_cj_test_payments

        WHERE id = $1
          AND checkout_id = $2
          AND stripe_payment_intent_id IS NULL
          AND status = 'prepared'
          AND tax_verified = FALSE
          AND warehouse_inventory_verified = FALSE

        RETURNING id
      `, [
        record.id,
        checkout.checkout_id
      ]);

      if (deleted.rowCount !== 1) {
        throw new CheckoutSessionError(
          "Unable to discard DB-only test record",
          409
        );
      }

      return {
        success: true,
        mode: "database_lock_test",
        checkoutId: checkout.checkout_id,
        discarded: true,
        previewOnly: true,
        paymentAllowed: false,
        stripePaymentIntentCreated: false,
        supplierOrderCreated: false
      };
    }
  );
}

module.exports = {
  createCJPaymentLockTest,
  discardCJPaymentLockTest
};
