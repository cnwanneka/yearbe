"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the exact worker validation without connecting to CJ or Postgres.
// Extract only the pure helper functions; never run the CLI worker.
const source = fs.readFileSync(
  path.join(__dirname, "../scripts/syncCJPublicProduct.js"), "utf8"
);
const start = source.indexOf("function quantity(");
const end = source.indexOf("async function fetchGbpRate(");
assert.ok(start >= 0 && end > start, "Inventory validation helpers not found");
const helpers = vm.runInNewContext(
  "(function() { " + source.slice(start, end) +
  "\n return { validatedInventory }; })()"
);

test("CJ warehouse type 2 is accepted as UNVERIFIED and preserved verbatim", () => {
  const row = {
    countryCode: "CN",
    cjInventory: 0,
    factoryInventory: 12948,
    totalInventory: 12948,
    verifiedWarehouse: 2,
    stock: []
  };
  const result = helpers.validatedInventory([row]);
  assert.equal(result.cj, 0);
  assert.equal(result.factory, 12948);
  assert.equal(result.reported, 12948);
  assert.equal(JSON.parse(result.json)[0].verifiedWarehouse, 2);
});

test("CJ warehouse type 1 is accepted without granting fulfilment permission", () => {
  const result = helpers.validatedInventory([{
    countryCode: "US", cjInventory: 4, factoryInventory: 0,
    totalInventory: 4, verifiedWarehouse: 1
  }]);
  assert.equal(result.cj, 4);
  assert.equal(Object.hasOwn(result, "paymentAllowed"), false);
});

test("Unrecognised warehouse verification type remains rejected", () => {
  assert.throws(() => helpers.validatedInventory([{
    countryCode: "CN", cjInventory: 1, factoryInventory: 0,
    totalInventory: 1, verifiedWarehouse: 3
  }]), /Unrecognised CJ warehouse inventory row/);
});

test("Missing origin and invalid inventory quantity fail closed", () => {
  assert.throws(() => helpers.validatedInventory([{
    cjInventory: 1, factoryInventory: 0, totalInventory: 1,
    verifiedWarehouse: 2
  }]), /Unrecognised CJ warehouse inventory row/);
  assert.throws(() => helpers.validatedInventory([{
    countryCode: "CN", cjInventory: -1, factoryInventory: 0,
    totalInventory: 0, verifiedWarehouse: 2
  }]), /cjInventory is invalid/);
});
