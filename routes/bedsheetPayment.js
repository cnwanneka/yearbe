

"use strict";

const express = require("express");
const pool = require("../database/db");

const {
  quoteBedsheetBasket,
  BedsheetBasketError
} = require("../services/bedsheetCatalogue");

const {
  getBedsheetPaymentMode
} = require("../services/bedsheetPaymentMode");

const router = express.Router();
const configuration = getBedsheetPaymentMode();

const secretKey = process.env.STRIPE_SECRET_KEY || "";
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || "";

const stripe = configuration.enabled
  ? require("stripe")(secretKey)
  : null;

class PaymentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "PaymentError";
    this.status = status;
  }
}

function checkPaymentsEnabled(req, res, next) {
  res.set("Cache-Control", "no-store");

  if (!configuration.enabled || !stripe) {
    return res.status(503).json({
      success: false,
      error: "Bedsheet checkout is not yet available"
    });
  }

  next();
}

router.use(checkPaymentsEnabled);

function validateCheckoutId(id) {
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
  ) {
    throw new PaymentError("Invalid checkout reference");
  }

  return id.toLowerCase();
}

function validateDelivery(details) {
  if (
    !details ||
    typeof details !== "object" ||
    Array.isArray(details)
  ) {
    throw new PaymentError("Delivery details missing");
  }

  function clean(value, maximum = 200) {
    if (
      typeof value !== "string" ||
      value.length > maximum
    ) {
      throw new PaymentError("Invalid delivery details");
    }

    return value.trim();
  }

  const delivery = {
    title: clean(details.title || ""),
    firstName: clean(details.firstName),
    lastName: clean(details.lastName),
    email: clean(details.email, 254),
    mobile: clean(details.mobile || ""),
    address: clean(details.address, 1000),
    addressLine1: clean(details.addressLine1 || ""),
    addressLine2: clean(details.addressLine2 || ""),
    addressLine3: clean(details.addressLine3 || ""),
    townCity: clean(details.townCity || ""),
    postcode: clean(
      details.postcode || "",
      20
    ).toUpperCase(),
    optOut: details.optOut === true
  };

  if (
    !delivery.firstName ||
    !delivery.lastName ||
    !delivery.address ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(delivery.email) ||
    !delivery.postcode
  ) {
    throw new PaymentError(
      "Complete all required delivery details"
    );
  }

  if (
    !/^(GIR\s?0AA|(?:[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}))$/.test(
      delivery.postcode
    )
  ) {
    throw new PaymentError(
      "A valid UK postcode is required"
    );
  }

  // Separate shipping arrangements are still required.
  if (/^(JE|GY|IM|BT)/.test(delivery.postcode)) {
    throw new PaymentError(
      "Delivery to this postcode requires support review"
    );
  }

  return delivery;
}

function verifyIntent(intent, order) {
  if (
    !intent ||
    intent.livemode !== configuration.expectedLivemode ||
    intent.currency !== "gbp" ||
    intent.amount !== order.amount_pence ||
    intent.metadata?.checkout_id !== order.checkout_id ||
    intent.metadata?.source !== "yearbe_bedsheets" ||
    (
      order.stripe_payment_intent_id &&
      intent.id !== order.stripe_payment_intent_id
    )
  ) {
    throw new Error(
      "Stripe payment verification mismatch"
    );
  }
}

// Stock reservation, sold counters and the paid order
// are committed together in a PostgreSQL transaction.
async function markOrderPaid(intent, order) {
  verifyIntent(intent, order);

  if (
    !order.stripe_payment_intent_id ||
    intent.status !== "succeeded" ||
    intent.amount_received !== order.amount_pence
  ) {
    throw new Error(
      "Stripe payment completion verification failed"
    );
  }

  const { commitVerifiedBedsheetPayment } =
    require("../services/bedsheetStock");

  return commitVerifiedBedsheetPayment(intent);
}

function handleError(res, error) {
  if (
    error instanceof PaymentError ||
    error instanceof BedsheetBasketError ||
    (
      error?.name === "BedsheetStockError" &&
      [400, 409].includes(error.status)
    )
  ) {
    return res.status(error.status).json({
      success: false,
      error: error.message
    });
  }

  console.error(
    "Bedsheet payment request failed:",
    error.message
  );

  return res.status(500).json({
    success: false,
    error: "Unable to process bedsheet payment"
  });
}

// ========================================
// POST /payment/quote
// ========================================

router.post("/quote", (req, res) => {
  try {
    const { amountPence } = quoteBedsheetBasket(
      req.body?.cart
    );

    return res.json({
      success: true,
      amount: amountPence,
      currency: "GBP",
      totalGBP: (amountPence / 100).toFixed(2)
    });

  } catch (error) {
    return handleError(res, error);
  }
});

// ========================================
// POST /payment
// ========================================

router.post("/", async (req, res) => {
  try {
    const checkoutId = validateCheckoutId(
      req.body?.checkoutId
    );

    const { items, amountPence } =
      quoteBedsheetBasket(req.body?.cart);

    const delivery = validateDelivery(
      req.body?.deliveryDetails
    );

    // Create or reuse a trusted pending order.
    await pool.query(`
      INSERT INTO yearbe_bedsheet_orders (
        checkout_id,
        cart,
        delivery_details,
        amount_pence
      )
      VALUES ($1, $2::jsonb, $3::jsonb, $4)
      ON CONFLICT (checkout_id) DO NOTHING
    `, [
      checkoutId,
      JSON.stringify(items),
      JSON.stringify(delivery),
      amountPence
    ]);

    // Prevent an existing checkout being altered.
    const found = await pool.query(`
      SELECT *,
        (
          cart = $2::jsonb
          AND delivery_details = $3::jsonb
          AND amount_pence = $4
        ) AS matching_checkout
      FROM yearbe_bedsheet_orders
      WHERE checkout_id = $1
    `, [
      checkoutId,
      JSON.stringify(items),
      JSON.stringify(delivery),
      amountPence
    ]);

    const order = found.rows[0];

    if (
      !order ||
      order.matching_checkout !== true
    ) {
      throw new PaymentError(
        "Checkout details or prices have changed. Start a new checkout.",
        409
      );
    }

    // An unstarted checkout must be fresh.
    // Never recreate a payment for an old checkout ID.
    if (!order.stripe_payment_intent_id) {
      const age = Date.now() -
        new Date(order.created_at).getTime();

      if (
        !Number.isFinite(age) ||
        age < 0 ||
        age >= 23 * 60 * 60 * 1000
      ) {
        throw new PaymentError(
          "This checkout requires payment review; start a new checkout.",
          409
        );
      }
    }

    // CRITICAL: Reserve stock BEFORE contacting Stripe.
    // A reservation is idempotent for the same checkout.
    //
    // Do not automatically release a reservation when
    // a Stripe request fails: a payment may be in flight.
    const { reserveBedsheetStock } =
      require("../services/bedsheetStock");

    await reserveBedsheetStock({
      checkoutId,
      items
    });

    let intent;

    if (order.stripe_payment_intent_id) {
      intent = await stripe.paymentIntents.retrieve(
        order.stripe_payment_intent_id
      );

    } else {

      // Production remains blocked by bedsheetPaymentMode.js.
      // Test payments only until launch checks are complete.
      intent = await stripe.paymentIntents.create(
        {
          amount: order.amount_pence,
          currency: "gbp",
          payment_method_types: ["card"],
          confirmation_method: "automatic",
          description: "Yearbe bedsheet order",
          metadata: {
            checkout_id: checkoutId,
            source: "yearbe_bedsheets"
          }
        },
        {
          idempotencyKey:
            `yearbe-bedsheets-${checkoutId}`
        }
      );

      verifyIntent(intent, order);

      const saved = await pool.query(`
        UPDATE yearbe_bedsheet_orders
        SET stripe_payment_intent_id = $2
        WHERE checkout_id = $1
          AND (
            stripe_payment_intent_id IS NULL
            OR stripe_payment_intent_id = $2
          )
      `, [checkoutId, intent.id]);

      if (saved.rowCount !== 1) {
        throw new Error(
          "Unable to associate Stripe payment with checkout"
        );
      }
    }

    verifyIntent(intent, order);

    return res.json({
      success: true,
      clientSecret: intent.client_secret,
      status: intent.status,
      amount: order.amount_pence,
      currency: "GBP"
    });

  } catch (error) {
    return handleError(res, error);
  }
});

// ========================================
// POST /payment/verify
// ========================================

router.post("/verify", async (req, res) => {
  try {
    const checkoutId = validateCheckoutId(
      req.body?.checkoutId
    );

    const found = await pool.query(`
      SELECT *
      FROM yearbe_bedsheet_orders
      WHERE checkout_id = $1
    `, [checkoutId]);

    const order = found.rows[0];

    if (!order?.stripe_payment_intent_id) {
      throw new PaymentError(
        "Payment reference not found",
        404
      );
    }

    // Check the real PaymentIntent status with Stripe.
    const intent = await stripe.paymentIntents.retrieve(
      order.stripe_payment_intent_id
    );

    verifyIntent(intent, order);

    if (
      intent.status !== "succeeded" ||
      intent.amount_received !== order.amount_pence
    ) {
      throw new PaymentError(
        "Payment has not been confirmed",
        409
      );
    }

    // Also atomically commits reserved inventory.
    await markOrderPaid(intent, order);

    return res.json({
      success: true,
      paid: true,
      amount: order.amount_pence,
      currency: "GBP"
    });

  } catch (error) {
    return handleError(res, error);
  }
});

// ========================================
// POST /payment/webhook
// ========================================
// Registered using express.raw() in server.js.

async function handleWebhook(req, res) {
  res.set("Cache-Control", "no-store");

  if (
    !configuration.enabled ||
    !stripe ||
    !configuration.webhookConfigured ||
    !webhookSecret.startsWith("whsec_")
  ) {
    return res.status(503).json({
      error: "Bedsheet Stripe webhook is unavailable"
    });
  }

  const signature = req.headers["stripe-signature"];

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
    console.warn(
      "Bedsheet webhook signature rejected"
    );

    return res.status(400).json({
      error: "Invalid webhook signature"
    });
  }

  if (
    event.livemode !==
    configuration.expectedLivemode
  ) {
    return res.status(400).json({
      error: "Wrong Stripe mode"
    });
  }

  if (
    event.type !==
    "payment_intent.succeeded"
  ) {
    return res.json({
      received: true,
      ignored: true
    });
  }

  const intent = event.data?.object;

  if (
    intent?.metadata?.source !==
    "yearbe_bedsheets"
  ) {
    return res.json({
      received: true,
      ignored: true
    });
  }

  try {
    const checkoutId = validateCheckoutId(
      intent.metadata?.checkout_id
    );

    const found = await pool.query(`
      SELECT *
      FROM yearbe_bedsheet_orders
      WHERE checkout_id = $1
    `, [checkoutId]);

    const order = found.rows[0];

    if (!order) {
      throw new Error(
        "Stripe event has no matching Yearbe order"
      );
    }

    await markOrderPaid(intent, order);

    return res.json({
      received: true
    });

  } catch (error) {
    console.error(
      "Bedsheet webhook reconciliation failed:",
      error.message
    );

    return res.status(500).json({
      error: "Webhook processing failed"
    });
  }
}

module.exports = router;
module.exports.handleWebhook = handleWebhook;
