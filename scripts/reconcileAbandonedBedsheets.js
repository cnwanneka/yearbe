
"use strict";

require("dotenv").config();

const { reconcileAbandonedBedsheets } = require("../services/reconcileAbandonedBedsheets");
const { getBedsheetPaymentMode } = require("../services/bedsheetPaymentMode");
const pool = require("../database/db");

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => !["--dry-run", "--apply"].includes(arg)) ||
      (args.includes("--apply") && args.includes("--dry-run"))) {
    throw new Error("Usage: node scripts/reconcileAbandonedBedsheets.js [--dry-run | --apply]");
  }

  const apply = args.includes("--apply");
  const mode = getBedsheetPaymentMode();
  if (!mode.enabled) {
    throw new Error("Stripe bedsheet payments are disabled for this environment");
  }

  if (!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
    // The manual tool is intentionally TEST-ONLY until the live release review.
    throw new Error("Abandonment reconciler is test-only; live keys blocked");
  }

  const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
  const result = await reconcileAbandonedBedsheets({ stripe, apply });
  console.log(apply ? "APPLY RESULTS" : "DRY RUN (NO MUTATIONS)");
  console.table(result);
  const unresolved = result.filter(r => r.action === "review_required").length;
  if (unresolved) {
    console.warn(`${unresolved} checkout(s) require manual review. No stock was released for them.`);
    process.exitCode = 2;
  }
}

main()
  .catch(error => {
    console.error("Bedsheet abandonment review failed:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
