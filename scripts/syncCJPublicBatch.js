"use strict";

// Public CJ batch coordinator; never handles payments, orders or fulfilment.
// Default is a read-only PLAN. Add --apply for bounded refreshes.
// Example: node scripts/syncCJPublicBatch.js --apply --max 3
require("dotenv").config();
const { Pool } = require("pg");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const LOCK = 81004;
const STATE_FILE = path.join(os.homedir(), ".yearbe-cj-public-batch-failures.json");
const SCAN_LIMIT = 1000;
function loadFailures() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid failure state");
    return data;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error("Cannot read batch failure state safely: " + error.message);
  }
}
function saveFailures(state) {
  const temp = STATE_FILE + "." + process.pid + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, STATE_FILE);
  } finally {
    try { fs.unlinkSync(temp); } catch (_) {}
  }
}
function nextCooldown(failures) {
  return Math.min(24, Math.pow(2, Math.min(5, failures - 1))) * 3600000;
}
function allowedProduct(row, state, now) {
  const entry = state[String(row.id)];
  return !entry || !Number.isFinite(Number(entry.retryAfter)) || Number(entry.retryAfter) <= now;
}
const CHILD_TIMEOUT_MS = 180000;

function optionsFrom(args) {
  let apply = false;
  let max = 3;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--apply" && !apply) {
      apply = true;
    } else if (args[i] === "--max") {
      const value = args[++i];
      if (!/^(?:[1-9]|10)$/.test(value || "")) {
        throw new Error("--max must be from 1 to 10");
      }
      max = Number(value);
    } else {
      throw new Error("Usage: node scripts/syncCJPublicBatch.js [--apply] [--max 1..10]");
    }
  }
  return { apply, max };
}

function safeConfig() {
  const host = process.env.CJ_PUBLIC_DB_HOST || "localhost";
  const port = Number(process.env.CJ_PUBLIC_DB_PORT || 5432);
  if (process.env.NODE_ENV === "production" ||
      process.env.YEARBE_CATALOGUE_PREVIEW !== "1" ||
      !["localhost", "127.0.0.1", "::1"].includes(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      process.env.CJ_PUBLIC_DB_NAME !== "yearbe_live" ||
      process.env.CJ_PUBLIC_DB_USER !== "yearbe_cj_reader" ||
      !process.env.CJ_PUBLIC_DB_PASSWORD ||
      process.env.CJ_SYNC_DB_USER !== "yearbe_cj_sync_worker" ||
      !process.env.CJ_SYNC_DB_PASSWORD ||
      process.env.CJ_SYNC_DB_PASSWORD === process.env.CJ_PUBLIC_DB_PASSWORD ||
      process.env.CJ_SYNC_DB_PASSWORD === process.env.DB_PASSWORD ||
      !process.env.CJ_API_KEY) {
    throw new Error("Safe local public catalogue and dedicated CJ sync worker are required.");
  }
  return { host, port };
}

// Refresh before the public quote gates expire (24h stock/availability,
// 72h costs). Never infer saleability from supplier-reported inventory.
const DUE_SQL = [
  "SELECT p.id, p.name FROM cj_products p",
  "WHERE p.status='draft' AND p.cj_product_id IS NOT NULL",
  "AND EXISTS (SELECT 1 FROM cj_variants v WHERE v.product_id=p.id)",
  "AND (",
  "p.availability_state IS DISTINCT FROM 'found'",
  "OR p.availability_checked_at IS NULL",
  "OR p.availability_checked_at < NOW()-INTERVAL '20 hours'",
  "OR p.variants_synced_at IS NULL",
  "OR p.variants_synced_at < NOW()-INTERVAL '20 hours'",
  "OR p.inventory_synced_at IS NULL",
  "OR p.inventory_synced_at < NOW()-INTERVAL '20 hours'",
  "OR EXISTS (SELECT 1 FROM cj_variants v WHERE v.product_id=p.id AND (",
  "v.variant_availability_state IS DISTINCT FROM 'found'",
  "OR v.variant_availability_checked_at IS NULL",
  "OR v.variant_availability_checked_at < NOW()-INTERVAL '20 hours'",
  "OR v.stock_checked_at IS NULL",
  "OR v.stock_checked_at < NOW()-INTERVAL '20 hours'",
  "OR v.cost_gbp_updated_at IS NULL",
  "OR v.cost_gbp_updated_at < NOW()-INTERVAL '60 hours'",
  "))",
  ") ORDER BY p.availability_checked_at ASC NULLS FIRST, p.id ASC LIMIT $1"
].join("\n");

function audit(record) {
  try {
    fs.appendFileSync(
      path.join(os.tmpdir(), "yearbe-cj-public-batch.jsonl"),
      JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n"
    );
  } catch (error) {
    console.error("Local audit log unavailable:", error.message);
  }
}

function refreshOne(id) {
  const worker = path.join(__dirname, "syncCJPublicProduct.js");
  return new Promise(resolve => {
    const child = spawn(
      process.execPath, [worker, "--product-id", String(id), "--apply"],
      {
        cwd: path.resolve(__dirname, ".."),
        env: process.env,
        stdio: ["ignore", "inherit", "inherit"],
        windowsHide: true
      }
    );
    let settled = false;
    const timer = setTimeout(() => child.kill(), CHILD_TIMEOUT_MS);
    child.on("error", error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      console.error("Could not run product refresh:", error.message);
      resolve(false);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) console.error("Product refresh stopped:", signal);
      resolve(code === 0 && !signal);
    });
  });
}

async function main(args = process.argv.slice(2)) {
  const { apply, max } = optionsFrom(args);
  const { host, port } = safeConfig();
  const pool = new Pool({
    host, port, database: "yearbe_live",
    user: "yearbe_cj_reader",
    password: process.env.CJ_PUBLIC_DB_PASSWORD,
    ssl: false, max: 1, connectionTimeoutMillis: 5000,
    options: "-c default_transaction_read_only=on"
  });
  let client, locked = false, failures = 0;
  try {
    client = await pool.connect();
    const check = await client.query("SELECT current_database() AS name");
    if (check.rows[0].name !== "yearbe_live") throw new Error("Wrong database");
    const claimed = await client.query(
      "SELECT pg_try_advisory_lock($1) AS locked", [LOCK]
    );
    if (!claimed.rows[0].locked) throw new Error("Another CJ batch is running");
    locked = true;
    const state = loadFailures();
    // Scan beyond the first page so failed products cannot starve the queue.
    const candidates = await client.query(DUE_SQL, [SCAN_LIMIT]);
    const now = Date.now();
    const selected = candidates.rows.filter(row => allowedProduct(row, state, now)).slice(0, max);
    const skipped = candidates.rows.length - candidates.rows.filter(row => allowedProduct(row, state, now)).length;
    const due = { rows: selected };
    console.log("Products cooling down:", skipped);
    console.log("Public CJ batch:", apply ? "APPLY" : "PLAN ONLY",
      "| selected:", due.rows.length, "| max:", max);
    audit({ action: "start", apply, max, selected: due.rows.length });
    for (const [index, row] of due.rows.entries()) {
      console.log("Product", row.id, row.name);
      if (!apply) continue;
      const ok = await refreshOne(row.id);
      if (!ok) {
        failures++;
        const previous = state[String(row.id)];
        const count = Math.min(100, (Number(previous?.failures) || 0) + 1);
        state[String(row.id)] = {
          failures: count,
          retryAfter: Date.now() + nextCooldown(count)
        };
      } else {
        delete state[String(row.id)];
      }
      saveFailures(state);
      console.log(ok ? "REFRESHED" : "FAILED (cooldown applied)", row.id);
      audit({ action: "product", productId: row.id, success: ok });
      if (index < due.rows.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
    audit({ action: "finish", apply, failed: failures });
    console.log("Batch complete. Failures:", failures,
      "| no Stripe capture or CJ orders enabled.");
  } finally {
    if (locked && client) {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => {});
    }
    if (client) client.release();
    await pool.end();
  }
  if (failures) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(error => {
    console.error("CJ batch stopped:", error.message);
    process.exitCode = 1;
  });
}
module.exports = { optionsFrom, DUE_SQL, nextCooldown, allowedProduct };
