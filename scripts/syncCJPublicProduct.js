"use strict";

// Public CJ catalogue sync: one EXISTING draft product at a time.
// Dry-run is the default. Applies only with explicit --apply.
// No new products, no orders, no payments, no stock reservations.
// Usage: node scripts/syncCJPublicProduct.js --product-id 7
//        node scripts/syncCJPublicProduct.js --product-id 7 --apply

require("dotenv").config();
const { Pool } = require("pg");
const { cjRequest } = require("../services/cjApi");

const HOST = process.env.CJ_PUBLIC_DB_HOST || "localhost";
const PORT = Number(process.env.CJ_PUBLIC_DB_PORT || 5432);
const ID = Number(process.argv[3]);
const APPLY = process.argv[4] === "--apply";
const LOCK = 81003;

function requireSafeConfig() {
  if (process.argv[2] !== "--product-id" ||
      !Number.isSafeInteger(ID) || ID <= 0 || ID > 2147483647 ||
      (process.argv.length !== 4 && process.argv.length !== 5) ||
      (process.argv.length === 5 && !APPLY)) {
    throw new Error("Usage: node scripts/syncCJPublicProduct.js --product-id 7 [--apply]");
  }
  if (process.env.NODE_ENV === "production" ||
      process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
      !["localhost", "127.0.0.1", "::1"].includes(HOST) ||
      !Number.isInteger(PORT) || PORT < 1 || PORT > 65535 ||
      process.env.CJ_PUBLIC_DB_NAME !== "yearbe_live" ||
      process.env.CJ_SYNC_DB_USER !== "yearbe_cj_sync_worker" ||
      !process.env.CJ_SYNC_DB_PASSWORD ||
      process.env.CJ_SYNC_DB_PASSWORD === process.env.CJ_PUBLIC_DB_PASSWORD ||
      process.env.CJ_SYNC_DB_PASSWORD === process.env.DB_PASSWORD ||
      !process.env.CJ_API_KEY ||
      (process.env.CJ_API_BASE_URL &&
       process.env.CJ_API_BASE_URL.replace(/\/$/, "") !==
       "https://developers.cjdropshipping.com/api2.0/v1")) {
    throw new Error("Public CJ sync disabled: local preview, dedicated writer, CJ API and DB guard required.");
  }
}

function positiveMoney(value, label) {
  if (value == null || value === "") throw new Error(label + " is missing");
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 100000) {
    throw new Error(label + " is invalid");
  }
  return n;
}

function quantity(value, label) {
  if (value == null || value === "") throw new Error(label + " is missing");
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(label + " is invalid");
  return n;
}

function sumQuantities(rows, field) {
  let n = 0;
  for (const row of rows) {
    n += quantity(row[field], field);
    if (!Number.isSafeInteger(n)) throw new Error("Inventory sum overflow");
  }
  return n;
}

// CJ documents verifiedWarehouse 1 = verified, 2 = unverified.
// This field is only preserved as supplier evidence; it never authorises payment.
function validatedInventory(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 100) {
    throw new Error("CJ warehouse inventory missing or oversized");
  }
  for (const row of entries) {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        typeof row.countryCode !== "string" ||
        !/^[A-Za-z]{2}$/.test(row.countryCode) ||
        (row.verifiedWarehouse != null &&
         ![1, 2, "1", "2"].includes(row.verifiedWarehouse))) {
      throw new Error("Unrecognised CJ warehouse inventory row");
    }
    for (const k of ["cjInventory", "factoryInventory", "totalInventory"]) {
      quantity(row[k], k);
    }
  }
  const cj = sumQuantities(entries, "cjInventory");
  const factory = sumQuantities(entries, "factoryInventory");
  const reported = sumQuantities(entries, "totalInventory");
  // Do not infer fulfilment readiness from reported or factory stock.
  return { cj, factory, reported, json: JSON.stringify(entries) };
}

async function fetchGbpRate() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch("https://api.frankfurter.dev/v2/rate/USD/GBP", {
      signal: controller.signal
    });
    if (!response.ok) throw new Error("Exchange-rate provider HTTP " + response.status);
    const data = await response.json();
    const rate = Number(data.rate);
    if (!Number.isFinite(rate) || rate <= 0 || rate >= 2 ||
        typeof data.date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(data.date)) {
      throw new Error("Exchange-rate response invalid");
    }
    const date = new Date(data.date + "T00:00:00Z").getTime();
    const age = Date.now() - date;
    if (!Number.isFinite(date) || age < -86400000 || age > 7 * 86400000) {
      throw new Error("Exchange-rate source date is stale");
    }
    return { rate, date: data.date };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSupplier(product, rows) {
  const details = await cjRequest(
    "/product/query?pid=" + encodeURIComponent(product.cj_product_id)
  );
  if (!details || String(details.pid) !== String(product.cj_product_id) ||
      !Array.isArray(details.variants) || !details.variants.length ||
      details.variants.length > 500) {
    throw new Error("CJ returned no matching product or valid variants");
  }

  // This first-stage public sync does not change the variant population.
  // Fail closed if CJ has added or removed variants; review before onboarding.
  const existing = new Map(rows.map(r => [String(r.cj_variant_id), r]));
  const variants = new Map();
  for (const v of details.variants) {
    const vid = String(v?.vid || "");
    if (!vid || !existing.has(vid) || variants.has(vid) ||
        typeof v.variantSku !== "string" ||
        !v.variantSku.trim() || v.variantSku.length > 100 ||
        (v.variantImage != null && (
          typeof v.variantImage !== "string" ||
          v.variantImage.length > 2048
        ))) {
      throw new Error("CJ variants changed or have invalid SKU/image; manual review required");
    }
    const price = positiveMoney(v.variantSellPrice, "supplier price");
    variants.set(vid, {
      vid, sku: v.variantSku.trim(),
      key: typeof v.variantKey === "string" ? v.variantKey.slice(0, 200) : null,
      image: v.variantImage || null,
      price
    });
  }
  if (variants.size !== existing.size) {
    throw new Error("CJ variant set differs from public catalogue; no changes made");
  }

  const data = await cjRequest(
    "/product/stock/getInventoryByPid?pid=" +
    encodeURIComponent(product.cj_product_id)
  );
  if (!Array.isArray(data?.variantInventories) ||
      data.variantInventories.length !== variants.size) {
    throw new Error("CJ inventory response incomplete; no changes made");
  }
  for (const v of data.variantInventories) {
    const vid = String(v?.vid || "");
    if (!variants.has(vid) || variants.get(vid).stock) {
      throw new Error("CJ returned unexpected/duplicate inventory variant");
    }
    variants.get(vid).stock = validatedInventory(v.inventory);
  }
  if ([...variants.values()].some(v => !v.stock)) {
    throw new Error("CJ inventory missing for one or more variants");
  }
  return [...variants.values()];
}

async function main() {
  requireSafeConfig();
  const db = new Pool({
    host: HOST, port: PORT, database: "yearbe_live",
    user: "yearbe_cj_sync_worker",
    password: process.env.CJ_SYNC_DB_PASSWORD,
    ssl: false, max: 1,
    connectionTimeoutMillis: 5000
  });
  let client, locked = false, transaction = false;
  try {
    client = await db.connect();
    const database = await client.query("SELECT current_database() AS name");
    if (database.rows[0].name !== "yearbe_live") {
      throw new Error("Wrong database; refusing sync");
    }
    const claim = await client.query(
      "SELECT pg_try_advisory_lock($1) AS locked", [LOCK]
    );
    if (!claim.rows[0].locked) {
      throw new Error("Another public CJ product sync is running");
    }
    locked = true;
    const productResult = await client.query(
      "SELECT id, cj_product_id, name, status FROM cj_products WHERE id=$1",
      [ID]
    );
    if (productResult.rowCount !== 1 ||
        productResult.rows[0].status !== "draft" ||
        !productResult.rows[0].cj_product_id) {
      throw new Error("Product missing, not draft or CJ ID unavailable");
    }
    const product = productResult.rows[0];
    const existing = await client.query(
      "SELECT id, product_id, cj_variant_id, sku FROM cj_variants WHERE product_id=$1 ORDER BY id",
      [ID]
    );
    if (existing.rowCount === 0 || existing.rowCount > 500) {
      throw new Error("Public product has no supported variants");
    }

    console.log("Public CJ catalogue sync:", product.name,
      "(product " + ID + ")");
    console.log("Mode:", APPLY ? "APPLY" : "DRY RUN (no changes)");
    const variants = await fetchSupplier(product, existing.rows);
    const fx = await fetchGbpRate();
    console.log("CJ variants checked:", variants.length);
    console.log("Fresh USD/GBP reference rate:", fx.rate, "dated", fx.date);
    for (const v of variants) {
      const cost = Math.round((v.price * fx.rate + Number.EPSILON) * 100) / 100;
      if (!Number.isFinite(cost) || cost <= 0 || cost > 100000) {
        throw new Error("Invalid converted GBP cost for CJ variant");
      }
      v.costGBP = cost;
      console.log("Variant", v.vid, "CJ warehouse", v.stock.cj,
        "factory", v.stock.factory, "reported", v.stock.reported);
    }

    if (!APPLY) {
      console.log("DRY RUN complete. Database was not modified.");
      return;
    }

    await client.query("BEGIN");
    transaction = true;
    for (const v of variants) {
      const original = existing.rows.find(x =>
        String(x.cj_variant_id) === v.vid
      );
      const updated = await client.query(
        "UPDATE cj_variants SET sku=$1, variant_key=$2, " +
        "supplier_price_usd=$3, variant_image_url=$4, " +
        "variant_availability_state='found', " +
        "variant_availability_checked_at=NOW(), variant_last_seen_at=NOW(), " +
        "cj_stock_quantity=$5, factory_stock_quantity=$6, " +
        "reported_stock_quantity=$7, warehouse_inventory=$8::jsonb, " +
        "stock_checked_at=NOW(), cost_gbp=$9, usd_to_gbp_rate=$10, " +
        "cost_gbp_updated_at=NOW() " +
        "WHERE id=$11 AND product_id=$12 AND cj_variant_id=$13",
        [v.sku, v.key, v.price, v.image,
          v.stock.cj, v.stock.factory, v.stock.reported, v.stock.json,
          v.costGBP, fx.rate, original.id, ID, v.vid]
      );
      if (updated.rowCount !== 1) {
        throw new Error("Variant changed during sync; rollback required");
      }
    }
    const updatedProduct = await client.query(
      "UPDATE cj_products SET availability_state='found', " +
      "availability_checked_at=NOW(), variants_synced_at=NOW(), " +
      "inventory_synced_at=NOW(), availability_not_found_count=0, " +
      "availability_error_code=NULL WHERE id=$1 AND status='draft'",
      [ID]
    );
    if (updatedProduct.rowCount !== 1) {
      throw new Error("Product no longer draft; rollback required");
    }
    await client.query("COMMIT");
    transaction = false;
    console.log("PUBLIC CJ SYNC COMPLETE for product", ID);
    console.log("No stock reserved. No payments or supplier orders enabled.");
  } catch (error) {
    if (transaction && client) {
      await client.query("ROLLBACK").catch(() => {});
    }
    console.error("Public CJ sync failed:", error.message);
    process.exitCode = 1;
  } finally {
    if (locked && client) {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => {});
    }
    if (client) client.release();
    await db.end();
  }
}

main();
