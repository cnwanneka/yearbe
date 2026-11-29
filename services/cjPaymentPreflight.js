
const {
  getCJCheckoutSession
} = require("./cjCheckoutSessions");

// Read-only CJ payment safety assessment.
// This does not authorise payment creation.

async function checkCJPaymentPreflight(body) {

  // Reuse existing token authentication,
  // preview-mode checks and session lookup.
  const session = await getCJCheckoutSession(body);

  const blockers = [];

  const expiresAt = Date.parse(
    session.expiresAt
  );

  if (
    session.status !== "preview_validated" ||
    session.validated !== true ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  ) {
    blockers.push(
      "Checkout is expired or requires revalidation."
    );
  }

  if (
    session.previewOnly !== true ||
    session.paymentAllowed !== false
  ) {
    blockers.push(
      "Checkout safety flags are invalid."
    );
  }

  if (
    session.currency !== "GBP" ||
    !Number.isSafeInteger(session.amountPence) ||
    session.amountPence <= 0
  ) {
    blockers.push(
      "Trusted checkout amount is invalid."
    );
  }

  const items = session.validation?.items;

  if (
    !Array.isArray(items) ||
    items.length === 0
  ) {
    blockers.push(
      "Supplier validation details are missing."
    );

  } else {

    const unverifiedStock = items.some(item =>
      item.inventoryVerified !== true ||
      item.stockSource !== "warehouse" ||
      item.requiresProcurement === true ||
      item.conditional === true
    );

    if (unverifiedStock) {
      blockers.push(
        "One or more products lack verified CJ warehouse stock."
      );
    }
  }

  if (
    session.conditional === true ||
    session.requiresProcurement === true
  ) {
    blockers.push(
      "Supplier procurement is required."
    );
  }

  if (
    !String(
      process.env.STRIPE_SECRET_KEY || ""
    ).startsWith("sk_test_")
  ) {
    blockers.push(
      "Stripe test-mode configuration is unavailable."
    );
  }

  // Hard safety restrictions.
  // Do not remove these until the full
  // tax, inventory and payment workflows
  // are implemented and tested.

  blockers.push(
    "Final retail taxes have not been calculated and verified."
  );

  blockers.push(
    "CJ Stripe PaymentIntent creation is not yet enabled."
  );

  return {

    success: true,

    checkoutId: session.checkoutId,

    checkoutStatus: session.status,

    checkoutRevision: session.revision,

    currency: "GBP",

    validatedSubtotalPence:
      session.amountPence,

    validatedSubtotalGBP:
      session.totalGBP,

    readyForPayment: false,

    previewOnly: true,

    paymentAllowed: false,

    stripePaymentIntentCreated: false,

    supplierOrderCreated: false,

    blockers
  };
}

module.exports = {
  checkCJPaymentPreflight
};
