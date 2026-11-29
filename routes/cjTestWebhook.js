
const secretKey =
  process.env.STRIPE_SECRET_KEY || "";

const webhookSecret =
  process.env.CJ_STRIPE_WEBHOOK_SECRET || "";

const previewEnabled =
  process.env.NODE_ENV !== "production" &&
  process.env.YEARBE_CATALOGUE_PREVIEW === "1";

const testMode =
  secretKey.startsWith("sk_test_");

const stripe = testMode
  ? require("stripe")(secretKey)
  : null;

// Signature verification only.
// Never updates an order, creates a PaymentIntent,
// or performs CJ supplier fulfilment.

async function handleCJTestWebhook(req, res) {

  res.set("Cache-Control", "no-store");

  if (
    !previewEnabled ||
    !testMode ||
    !stripe ||
    !webhookSecret.startsWith("whsec_")
  ) {
    return res.status(503).json({
      error: "CJ test webhook is unavailable"
    });
  }

  const signature =
    req.headers["stripe-signature"];

  if (
    typeof signature !== "string" ||
    !Buffer.isBuffer(req.body)
  ) {
    return res.status(400).json({
      error: "Invalid webhook request"
    });
  }

  let event;

  try {

    event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      webhookSecret
    );

  } catch (error) {

    console.error(
      "CJ webhook signature rejected:",
      error.message
    );

    return res.status(400).json({
      error: "Invalid webhook signature"
    });
  }

  if (event.livemode !== false) {
    return res.status(400).json({
      error: "Live events are disabled"
    });
  }

  const source =
    event.data?.object?.metadata?.source;

  // Reject unexpected CJ payment events.
  // Never acknowledge a CJ payment as processed
  // while the payment workflow is disabled.
  if (
    event.type === "payment_intent.succeeded" &&
    source === "yearbe_cj"
  ) {

    console.error(
      "CJ payment event requires review:",
      event.id
    );

    return res.status(503).json({
      error: "CJ payment processing is disabled"
    });
  }

  // Other correctly signed test events can
  // be acknowledged without modifying orders.
  console.log(
    "CJ test webhook signature verified:",
    event.type
  );

  return res.json({
    received: true,
    ignored: true,
    cjPaymentProcessingEnabled: false
  });
}

module.exports = {
  handleCJTestWebhook
};
