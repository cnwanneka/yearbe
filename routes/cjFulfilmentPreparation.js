
"use strict";

// Public checkout review -> internal supplier-order PLAN only.
// No CJ or Stripe API calls, payment endpoints, or order dispatch.
const express = require("express");
const rateLimit = require("express-rate-limit");
const {
  prepareCJFulfilmentPlan,
  FulfilmentPlanError
} = require("../services/cjFulfilmentPreparation");

const router = express.Router();
router.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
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
  if (
    !input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).some(key => !["checkoutId", "checkoutToken"].includes(key))
  ) {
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

module.exports = router;
