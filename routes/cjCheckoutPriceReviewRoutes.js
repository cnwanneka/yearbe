
"use strict";

const express = require("express");
const {
  checkCJCheckoutPriceReview
} = require("../services/cjCheckoutPriceReview");
const {
  CheckoutSessionError
} = require("../services/cjCheckoutSessions");

const router = express.Router();

// Same local-only restriction as the existing CJ catalogue router.
router.use((req, res, next) => {
  const localAddresses = [
    "127.0.0.1", "::1", "::ffff:127.0.0.1"
  ];

  if (!localAddresses.includes(req.socket.remoteAddress)) {
    return res.status(403).json({ error: "Local preview only" });
  }

  next();
});

router.post("/", async (req, res) => {
  res.set("Cache-Control", "no-store");

  try {
    const review = await checkCJCheckoutPriceReview(req.body || {});
    return res.json(review);
  } catch (error) {
    if (error instanceof CheckoutSessionError) {
      return res.status(error.status).json({
        success: false,
        previewOnly: true,
        paymentAllowed: false,
        error: error.message
      });
    }

    console.error("CJ checkout price review failed:", error.message);
    return res.status(500).json({
      success: false,
      previewOnly: true,
      paymentAllowed: false,
      error: "Unable to review the checkout price"
    });
  }
});

module.exports = router;
