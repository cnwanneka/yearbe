
"use strict";

// Public fulfilment PREVIEW only: plan creation and encrypted address capture.
// Neither route can create a Stripe payment or submit an order to CJ.
const express = require("express");
const rateLimit = require("express-rate-limit");
const {
  prepareCJFulfilmentPlan,
  FulfilmentPlanError
} = require("../services/cjFulfilmentPreparation");
const {
  saveCJDeliveryAddress,
  DeliveryAddressError
} = require("../services/cjDeliveryAddress");

const router = express.Router();

router.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Content-Type-Options", "nosniff");
  if (
    process.env.NODE_ENV === "production" &&
    (process.env.YEARBE_CJ_PUBLIC_CATALOGUE !== "1" ||
     process.env.YEARBE_CJ_PUBLIC_CHECKOUT_REVIEW !== "1" ||
     process.env.YEARBE_CJ_PUBLIC_FULFILMENT_PREVIEW !== "1")
  ) {
    return res.status(503).json({
      success: false,
      error: "Fulfilment preparation is not enabled."
    });
  }
  next();
});

router.post("/prepare", async (req, res) => {
  const input = req.body;
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !["checkoutId", "checkoutToken"].includes(key))) {
    return res.status(400).json({ success: false, error: "Invalid checkout reference." });
  }
  try {
    const plan = await prepareCJFulfilmentPlan(input);
    return res.status(plan.reused ? 200 : 201).json(plan);
  } catch (error) {
    if (error instanceof FulfilmentPlanError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    console.error("CJ fulfilment preparation failed:", error.message);
    return res.status(503).json({
      success: false,
      error: "Unable to prepare supplier order plan."
    });
  }
});

// Only the existing authenticated plan can save an address.
router.post("/address", async (req, res) => {
  if (process.env.NODE_ENV === "production" &&
      process.env.YEARBE_CJ_PUBLIC_DELIVERY_ADDRESS !== "1") {
    return res.status(503).json({
      success: false,
      error: "Delivery-address collection is not enabled."
    });
  }
  // Local development cannot collect contact details from remote clients.
  if (process.env.NODE_ENV !== "production" &&
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) {
    return res.status(403).json({ success: false, error: "Local preview only." });
  }
  const input = req.body;
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      JSON.stringify(input).length > 4096 ||
      Object.keys(input).some(key => ![
        "checkoutId", "checkoutToken", "destination", "postcode", "address"
      ].includes(key))) {
    return res.status(400).json({
      success: false,
      error: "Invalid delivery-address request."
    });
  }
  try {
    const saved = await saveCJDeliveryAddress(input);
    return res.status(saved.reused ? 200 : 201).json(saved);
  } catch (error) {
    if (error instanceof DeliveryAddressError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    // Never log raw request bodies, tokens, email or physical addresses.
    console.error("CJ delivery-address storage error:", error.code || error.name);
    return res.status(503).json({
      success: false,
      error: "Delivery details could not be saved. Please try again."
    });
  }
});

module.exports = router;
