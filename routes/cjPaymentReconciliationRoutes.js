
"use strict";

const express = require("express");

const {
  checkCJPaymentReconciliation
} = require("../services/cjPaymentReconciliation");

const {
  CheckoutSessionError
} = require("../services/cjCheckoutSessions");

const router = express.Router();

// Development-only route. Never expose through a public proxy.
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  const localAddresses = [
    "127.0.0.1",
    "::1",
    "::ffff:127.0.0.1"
  ];

  if (!localAddresses.includes(req.socket.remoteAddress)) {
    return res.status(403).json({
      error: "Local preview only"
    });
  }

  next();
});

router.post("/", async (req, res) => {
  try {
    const data = await checkCJPaymentReconciliation(
      req.body || {}
    );

    return res.json(data);

  } catch (error) {
    if (error instanceof CheckoutSessionError) {
      return res.status(error.status).json({
        success: false,
        previewOnly: true,
        paymentAllowed: false,
        error: error.message
      });
    }

    console.error(
      "CJ payment reconciliation failed:",
      error.message
    );

    return res.status(500).json({
      success: false,
      previewOnly: true,
      paymentAllowed: false,
      error: "Payment review unavailable"
    });
  }
});

module.exports = router;
