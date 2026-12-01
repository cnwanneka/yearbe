
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../database/db.js"), "utf8");

function loadDatabase(env) {
  const calls = [];
  const exports = { exports: {} };
  const compiled = vm.runInNewContext(
    `(function(require, module, process) { ${source}\n})`,
    { Error }
  );
  compiled(name => {
    if (name === "dotenv") return { config() {} };
    if (name === "pg") return { Pool: class Pool {
      constructor(options) { calls.push(options); }
    }};
    throw new Error(`Unknown require: ${name}`);
  }, exports, { env });
  return calls;
}

test("existing yearbe is still allowed for development", () => {
  const calls = loadDatabase({ NODE_ENV: "development", DB_NAME: "yearbe" });
  assert.equal(calls[0].database, "yearbe");
});

test("production can never use historical development database", () => {
  assert.throws(() => loadDatabase({ NODE_ENV: "production", DB_NAME: "yearbe" }), /Production database blocked/);
});

test("development can never use live inventory", () => {
  assert.throws(() => loadDatabase({ NODE_ENV: "development", DB_NAME: "yearbe_live" }), /cannot connect/);
});

test("production must have an explicit live data marker", () => {
  assert.throws(() => loadDatabase({ NODE_ENV: "production", DB_NAME: "yearbe_live" }), /Production database blocked/);
});

test("matching production environment can only use yearbe_live", () => {
  const calls = loadDatabase({
    NODE_ENV: "production",
    DB_NAME: "yearbe_live",
    YEARBE_DATA_ENV: "live"
  });
  assert.equal(calls[0].database, "yearbe_live");
});

test("free delivery summary is included in both basket and checkout", () => {
  const app = fs.readFileSync(path.join(__dirname, "../src/App.js"), "utf8");
  const summary = fs.readFileSync(
    path.join(__dirname, "../src/components/BedsheetFreeDeliverySummary.js"), "utf8"
  );
  assert.match(app, /stage="basket"/);
  assert.match(app, /stage="checkout"/);
  assert.match(summary, /FREE — £0\.00/);
  assert.match(summary, /999/);
  assert.match(summary, /1199/);
});
