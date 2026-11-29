
const pool = require("../database/db");

const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

// This service prepares and checks a CJ payment attempt.
// Stripe PaymentIntent creation is intentionally disabled.
// Never use client-provided prices, tax values or stock flags.

function ensureDevelopmentTestMode() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
    !String(process.env.STRIPE_SECRET_KEY || "")
      .startsWith("sk_test_")
  ) {
    throw new CheckoutSessionError(
      "CJ payment preparation is unavailable",
      503
    );
  }
}

function getSnapshotAmountPence(snapshot) {
  const total = snapshot?.totalGBP;

  if (
    typeof total !== "string" ||
    !/^(0|[1-9]\d*)\.\d{2}$/.test(total)
  ) {
    return null;
  }

  const amount = Number(total.replace(".", ""));

  return Number.isSafeInteger(amount)
    ? amount
    : null;
}

function warehouseStockVerified(snapshot) {
  const items = snapshot?.items;

  if (!Array.isArray(items) || items.length === 0) {
    return false;
  }

  return items.every(item =>
    item.inventoryVerified === true &&
    item.stockSource === "warehouse" &&
    item.requiresProcurement === false &&
    item.conditional !== true
  );
}

function finalTaxesVerified(snapshot) {
  // These fields are intentionally not populated
  // by the current CJ preview validation.
  //
  // A future server-side tax service must calculate
  // and persist verified retail taxes before this
  // condition can become true.

  return (
    snapshot?.finalRetailTaxVerified === true &&
    Number.isSafeInteger(
      snapshot.finalRetailTaxPence
    ) &&
    snapshot.finalRetailTaxPence >= 0
  );
}

async function prepareCJStripePayment(body) {
  ensureDevelopmentTestMode();

  const {
    checkoutId,
    tokenHash
  } = getCheckoutAccess(body);

  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    await client.query(
      "SET LOCAL lock_timeout = '5s'"
    );

    // Use the same checkout-row locking protocol
    // as supplier revalidation and DB lock tests.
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
        (expires_at > NOW()) AS not_expired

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

    // Inspect all payment records while holding
    // the checkout lock.
    const paymentRecords = await client.query(`
      SELECT
        id,
        checkout_revision,
        status,
        stripe_payment_intent_id

      FROM yearbe_cj_test_payments

      WHERE checkout_id = $1

      FOR UPDATE
    `, [
      checkout.checkout_id
    ]);

    const snapshot =
      checkout.validation_snapshot || {};

    const blockers = [];

    if (
      !Number.isInteger(body.checkoutRevision) ||
      body.checkoutRevision !== checkout.revision
    ) {
      blockers.push(
        "Checkout revision is missing or has changed."
      );
    }

    if (
      checkout.status !== "preview_validated" ||
      checkout.not_expired !== true
    ) {
      blockers.push(
        "Checkout is expired or requires supplier revalidation."
      );
    }

    if (
      checkout.currency !== "GBP" ||
      !Number.isSafeInteger(checkout.amount_pence) ||
      checkout.amount_pence <= 0
    ) {
      blockers.push(
        "Trusted checkout amount or currency is invalid."
      );
    }

    const snapshotAmountPence =
      getSnapshotAmountPence(snapshot);

    if (
      snapshot.success !== true ||
      snapshot.validated !== true ||
      snapshot.currency !== "GBP" ||
      snapshotAmountPence === null ||
      snapshotAmountPence !== checkout.amount_pence
    ) {
      blockers.push(
        "Supplier validation does not match the trusted checkout total."
      );
    }

    if (paymentRecords.rowCount > 0) {
      blockers.push(
        "Checkout already has a payment record and requires review."
      );
    }

    if (checkout.preview_only !== false) {
      blockers.push(
        "Checkout remains in preview-only mode."
      );
    }

    if (checkout.payment_allowed !== true) {
      blockers.push(
        "Checkout has not been approved for payment."
      );
    }

    if (!warehouseStockVerified(snapshot)) {
      blockers.push(
        "Confirmed CJ warehouse inventory has not been verified."
      );
    }

    if (!finalTaxesVerified(snapshot)) {
      blockers.push(
        "Final retail taxes have not been calculated and verified."
      );
    }

    // Mandatory final safety gate.
    // No Stripe API call exists in this service.
    blockers.push(
      "CJ Stripe PaymentIntent creation is intentionally disabled."
    );

    const response = {
      success: true,
      mode: "cj_stripe_payment_preparation",
      checkoutId: checkout.checkout_id,
      checkoutRevision: checkout.revision,

      trustedAmountPence: checkout.amount_pence,
      currency: checkout.currency,

      checkoutStatus: checkout.status,
      sessionNotExpired:
        checkout.not_expired === true,

      existingPaymentRecords:
        paymentRecords.rowCount,

      warehouseInventoryVerified:
        warehouseStockVerified(snapshot),

      finalRetailTaxVerified:
        finalTaxesVerified(snapshot),

      readyForPayment: false,
      paymentAllowed: false,
      previewOnly: true,

      paymentRecordCreated: false,
      stripePaymentIntentCreated: false,
      supplierOrderCreated: false,

      blockers
    };

    await client.query("COMMIT");
    transactionOpen = false;

    return response;

  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "CJ payment preparation rollback failed:",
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

module.exports = {
  prepareCJStripePayment
};
