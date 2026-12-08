"use strict";

// Read-only safety smoke test for the LOCAL Yearbe CJ Stripe sandbox.
// No Stripe PaymentIntent is created by these tests.
// Run: node scripts/testCJStripeSandboxSafety.js
const assert = require("node:assert/strict");

const BASE = "http://localhost:3001/api/cj/stripe-sandbox";
const UUID = "2a50c244-4f77-40ac-a81e-d4d701576719";

async function jsonRequest(path, method = "GET", body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(BASE + path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal
    });
    const contentType = response.headers.get("content-type") || "";
    assert.match(contentType, /application\/json/i,
      "Expected JSON; ensure the separate Node backend runs on port 3001.");
    return { status: response.status, data: await response.json() };
  } finally {
    clearTimeout(timeout);
  }
}

async function main() {
  const health = await jsonRequest("/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.success, true);
  assert.equal(health.data.sandboxOnly, true);
  assert.equal(health.data.livemode, false);
  assert.equal(health.data.localOnly, true);
  assert.equal(health.data.customerPaymentAllowed, false);
  assert.equal(health.data.supplierOrderAllowed, false);
  console.log("PASS: Local Stripe sandbox is test-only.");

  // The caller may NOT send a browser-controlled price or approval flag.
  // Validation must reject these requests BEFORE any Stripe API call.
  const forgedBasket = await jsonRequest("/prepare", "POST", {
    checkoutId: UUID,
    destination: "GB",
    postcode: "SW1A 1AA",
    amountPence: 1,
    paymentAllowed: true,
    items: [{
      variantId: 6,
      quantity: 2,
      shippingMethod: "CJPacket Ordinary"
    }]
  });
  assert.equal(forgedBasket.status, 400);
  assert.equal(forgedBasket.data.success, false);
  console.log("PASS: Browser-controlled prices/approval rejected.");

  const forgedConnection = await jsonRequest(
    "/connection-test/prepare", "POST",
    { checkoutId: UUID, amountPence: 1 }
  );
  assert.equal(forgedConnection.status, 400);
  assert.equal(forgedConnection.data.success, false);
  console.log("PASS: Fixed-price diagnostic rejects altered amounts.");

  const missingSelection = await jsonRequest("/prepare", "POST", {
    checkoutId: UUID,
    destination: "GB",
    postcode: "SW1A 1AA",
    items: []
  });
  assert.equal(missingSelection.status, 400);
  console.log("PASS: Empty baskets rejected.");

  const duplicateSelection = await jsonRequest("/prepare", "POST", {
    checkoutId: UUID,
    destination: "GB",
    postcode: "SW1A 1AA",
    items: [
      { variantId: 6, quantity: 1, shippingMethod: "CJPacket Ordinary" },
      { variantId: 6, quantity: 1, shippingMethod: "CJPacket Ordinary" }
    ]
  });
  assert.equal(duplicateSelection.status, 400);
  console.log("PASS: Duplicate variants rejected.");

  const forgedStatus = await jsonRequest("/status", "POST", {
    intentId: "invalid",
    checkoutId: UUID
  });
  assert.equal(forgedStatus.status, 400);
  console.log("PASS: Invalid Stripe test references rejected.");
  console.log("\nAll local CJ Stripe safety smoke checks passed.");
  console.log("No Stripe intents or supplier orders were created by this script.");
}

main().catch(error => {
  console.error("CJ Stripe safety checks FAILED:", error.message);
  process.exitCode = 1;
});
