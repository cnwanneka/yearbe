
"use strict";

const express = require("express");
const {
  listCJProductEvidence,
  addCJProductEvidence
} = require("../services/cjProductEvidenceLibrary");
const { CheckoutSessionError } = require("../services/cjCheckoutSessions");

const router = express.Router();

// Mounted below existing /api/cj local-only middleware.
// Keep a second local check so accidental remounting does not expose writes.
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
  if (!local.includes(req.socket.remoteAddress)) {
    return res.status(403).json({ success: false, error: "Local preview only" });
  }
  next();
});

async function send(req, res, operation) {
  try {
    const result = await operation(req.body || {});
    return res.json(result);
  } catch (error) {
    console.error("CJ product evidence error:", error.message);
    const status = error instanceof CheckoutSessionError
      ? error.status || 400 : 500;
    return res.status(status).json({
      success: false,
      previewOnly: true,
      paymentAllowed: false,
      error: status === 500
        ? "Unable to process product evidence"
        : error.message
    });
  }
}

router.post("/list", (req, res) => send(req, res, listCJProductEvidence));
router.post("/add", (req, res) => send(req, res, addCJProductEvidence));

module.exports = router;
