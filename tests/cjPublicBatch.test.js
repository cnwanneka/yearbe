"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { optionsFrom, DUE_SQL, nextCooldown, allowedProduct } = require("../scripts/syncCJPublicBatch");

test("planning is the default; no apply flag is inferred", () => {
  assert.deepEqual(optionsFrom([]), { apply: false, max: 3 });
  assert.deepEqual(optionsFrom(["--max", "2"]), { apply: false, max: 2 });
});

test("apply requires an explicit flag and bounded selection", () => {
  assert.deepEqual(optionsFrom(["--apply", "--max", "10"]),
    { apply: true, max: 10 });
  assert.throws(() => optionsFrom(["--max", "11"]), /--max/);
  assert.throws(() => optionsFrom(["--max", "0"]), /--max/);
  assert.throws(() => optionsFrom(["--unknown"]), /Usage/);
});

test("selection is read-only and targets stale draft products", () => {
  assert.match(DUE_SQL, /^SELECT /);
  assert.match(DUE_SQL, /p\.status='draft'/);
  assert.match(DUE_SQL, /20 hours/);
  assert.match(DUE_SQL, /60 hours/);
  assert.match(DUE_SQL, /LIMIT \$1/);
  assert.doesNotMatch(DUE_SQL, /\b(?:UPDATE|DELETE|INSERT|TRUNCATE)\b/);
});

test("failed product receives increasing cooldown instead of monopolising batch", () => {
  assert.equal(nextCooldown(1), 3600000);
  assert.equal(nextCooldown(2), 7200000);
  assert.equal(nextCooldown(3), 14400000);
  assert.equal(nextCooldown(100), 86400000);
  const now = Date.now();
  assert.equal(allowedProduct({id: 2}, {"2": { retryAfter: now + 5000 }}, now), false);
  assert.equal(allowedProduct({id: 3}, {}, now), true);
  assert.equal(allowedProduct({id: 2}, {"2": { retryAfter: now - 1 }}, now), true);
});
