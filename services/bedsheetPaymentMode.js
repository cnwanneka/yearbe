
"use strict";

// This release intentionally does not authorise live bedsheet payments.
// A later audited release must implement atomic stock reservation,
// live customer emails, shipping/tax approval and refund operations.
const LIVE_RELEASE_APPROVED_IN_CODE = false;

function getBedsheetPaymentMode(env = process.env) {
  const key = String(env.STRIPE_SECRET_KEY || "");
  const webhook = String(env.STRIPE_WEBHOOK_SECRET || "");
  const production = env.NODE_ENV === "production";

  if (!production && key.startsWith("sk_test_")) {
    return Object.freeze({
      enabled: true,
      mode: "test",
      expectedLivemode: false,
      webhookConfigured: webhook.startsWith("whsec_")
    });
  }

  // NOTE: even setting the switch and a sk_live_ key will not open
  // checkout until the release guard in code is intentionally replaced
  // after real stock and fulfilment controls have been implemented.
  if (
    production &&
    LIVE_RELEASE_APPROVED_IN_CODE &&
    env.YEARBE_BEDSHEET_LIVE_ENABLED === "1" &&
    key.startsWith("sk_live_") &&
    webhook.startsWith("whsec_")
  ) {
    return Object.freeze({
      enabled: true,
      mode: "live",
      expectedLivemode: true,
      webhookConfigured: true
    });
  }

  return Object.freeze({
    enabled: false,
    mode: "disabled",
    expectedLivemode: null,
    webhookConfigured: false
  });
}

module.exports = { getBedsheetPaymentMode };
