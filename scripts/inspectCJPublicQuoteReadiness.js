"use strict";
// Read-only public CJ quote diagnostic. Never updates stock or timestamps.
// Run: node scripts/inspectCJPublicQuoteReadiness.js "Car Steering Wheel Lock with Keys" "Silver"
require("dotenv").config();
const { Pool } = require("pg");
const host = process.env.CJ_PUBLIC_DB_HOST || "localhost";
const port = Number(process.env.CJ_PUBLIC_DB_PORT || 5432);
const correctlyConfigured =
  ["localhost", "127.0.0.1", "::1"].includes(host) &&
  Number.isInteger(port) && port > 0 && port <= 65535 &&
  process.env.CJ_PUBLIC_DB_NAME === "yearbe_live" &&
  process.env.CJ_PUBLIC_DB_USER === "yearbe_cj_reader" &&
  Boolean(process.env.CJ_PUBLIC_DB_PASSWORD);

function recent(value, hours) {
  if (!value) return false;
  const age = Date.now() - new Date(value).getTime();
  return Number.isFinite(age) && age >= 0 && age <= hours * 3600000;
}
function check(label, value, ok, failures) {
  console.log((ok ? "PASS " : "BLOCK ") + label + ": " + (value ?? "missing"));
  if (!ok) failures.push(label);
}

async function main() {
  if (!correctlyConfigured) throw new Error("Public SELECT-only database configuration unavailable.");
  const product = String(process.argv[2] || "").trim();
  const option = String(process.argv[3] || "").trim();
  if (process.argv.length !== 4 || !product || !option ||
      product.length > 120 || option.length > 120) {
    throw new Error('Usage: node scripts/inspectCJPublicQuoteReadiness.js "Car Steering Wheel Lock with Keys" "Silver"');
  }

  const db = new Pool({
    host, port, database: "yearbe_live",
    user: "yearbe_cj_reader",
    password: process.env.CJ_PUBLIC_DB_PASSWORD,
    ssl: false, max: 1, connectionTimeoutMillis: 5000,
    options: "-c default_transaction_read_only=on"
  });
  try {
    const result = await db.query(
      "SELECT p.id AS product_id, p.name, p.status, p.availability_state, " +
      "p.availability_checked_at, p.variants_synced_at, p.inventory_synced_at, " +
      "v.id AS variant_id, v.variant_key, v.variant_availability_state, " +
      "v.variant_availability_checked_at, v.stock_checked_at, " +
      "v.cost_gbp_updated_at, v.reported_stock_quantity, " +
      "v.supplier_price_usd, v.cost_gbp, v.usd_to_gbp_rate, " +
      "(v.sku IS NOT NULL AND LENGTH(TRIM(v.sku)) > 0) AS has_sku " +
      "FROM cj_products p JOIN cj_variants v ON v.product_id=p.id " +
      "WHERE LOWER(p.name)=LOWER($1) AND LOWER(v.variant_key)=LOWER($2) " +
      "ORDER BY v.id LIMIT 5",
      [product, option]
    );
    if (result.rows.length === 0) {
      console.log("NO MATCH: Check the product and variant names shown in the public catalogue.");
    }
    for (const row of result.rows) {
      const failures = [];
      console.log("\nProduct: " + row.name + " (ID " + row.product_id + ")");
      console.log("Option: " + row.variant_key + " (variant ID " + row.variant_id + ")");
      check("product status", row.status, row.status === "draft", failures);
      check("product availability", row.availability_state, row.availability_state === "found", failures);
      check("product availability timestamp", row.availability_checked_at, recent(row.availability_checked_at, 24), failures);
      check("variants synced timestamp", row.variants_synced_at, recent(row.variants_synced_at, 24), failures);
      check("inventory synced timestamp", row.inventory_synced_at, recent(row.inventory_synced_at, 24), failures);
      check("variant availability", row.variant_availability_state, row.variant_availability_state === "found", failures);
      check("variant availability timestamp", row.variant_availability_checked_at, recent(row.variant_availability_checked_at, 24), failures);
      check("stock timestamp", row.stock_checked_at, recent(row.stock_checked_at, 24), failures);
      check("GBP cost timestamp", row.cost_gbp_updated_at,
        recent(row.cost_gbp_updated_at, 72) &&
        new Date(row.cost_gbp_updated_at).getTime() >= new Date(row.variants_synced_at).getTime(), failures);
      check("reported stock", row.reported_stock_quantity, Number(row.reported_stock_quantity) > 0, failures);
      check("supplier USD price", row.supplier_price_usd, Number(row.supplier_price_usd) > 0, failures);
      check("GBP cost", row.cost_gbp, Number(row.cost_gbp) > 0, failures);
      check("USD/GBP rate", row.usd_to_gbp_rate, Number(row.usd_to_gbp_rate) > 0, failures);
      check("variant SKU", row.has_sku ? "present" : "missing", row.has_sku === true, failures);
      console.log(failures.length
        ? "\nQuote blocked by: " + failures.join("; ")
        : "\nCatalogue gates passed. Live CJ freight may still be unavailable.");
    }
    console.log("\nRead-only inspection complete. No CJ API calls or database writes.");
  } finally {
    await db.end();
  }
}

main().catch(error => {
  console.error("Inspection failed:", error.message);
  process.exitCode = 1;
});
