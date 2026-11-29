
"use strict";
// Offline security/unit test. No live PostgreSQL, Stripe or CJ API requests.
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

process.env.NODE_ENV = "development";
process.env.YEARBE_CATALOGUE_PREVIEW = "1";
process.env.STRIPE_SECRET_KEY = "sk_test_mock_only_not_a_real_key";

const table = [];
let selectedRevision = 1;
let expired = false;
let writes = [];
const checkout = {
  checkout_id: "mock-checkout",
  revision: 1,
  status: "preview_validated",
  preview_only: true,
  payment_allowed: false,
  currency: "GBP",
  amount_pence: 1948,
  checkout_request: { items: [{ variantId: 6, quantity: 2 }] },
  validation_snapshot: { success: true, validated: true, totalGBP: "19.48" },
  not_expired: true
};
class CheckoutSessionError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
const client = {
  async query(sql, args = []) {
    const q = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(q)) return { rows: [] };
    if (q.includes("FROM yearbe_cj_checkout_sessions")) {
      return { rows: args[0] === "mock-checkout" && args[1] === "goodhash"
        ? [{ ...checkout, revision: selectedRevision, not_expired: !expired }] : [] };
    }
    if (q.includes("SELECT COUNT(*)")) return { rows: [{ count: table.length }] };
    if (q.includes("INSERT INTO yearbe_cj_import_evidence")) {
      writes.push(q);
      const row = {
        id: table.length + 1, variant_id: args[2], evidence_type: args[3],
        evidence_value: args[4], source_kind: args[5], source_reference: args[6],
        note: args[7], created_at: new Date()
      };
      table.push(row);
      return { rows: [row] };
    }
    if (q.includes("FROM yearbe_cj_import_evidence")) return { rows: [...table].reverse() };
    throw new Error(`Unexpected SQL: ${q}`);
  },
  release() {}
};
const fakePool = { connect: async () => client };
const realLoad = Module._load;
Module._load = function(request, parent, main) {
  if (parent?.filename.endsWith(`${path.sep}cjImportEvidence.js`)) {
    if (request === "../database/db") return fakePool;
    if (request === "./cjCheckoutSessions") return {
      getCheckoutAccess(body) {
        if (body.checkoutToken !== "goodtoken") throw new CheckoutSessionError("Bad token", 401);
        return { checkoutId: body.checkoutId, tokenHash: "goodhash" };
      },
      CheckoutSessionError
    };
  }
  return realLoad.call(this, request, parent, main);
};
const service = require("../services/cjImportEvidence");
Module._load = realLoad;
const auth = { checkoutId: "mock-checkout", checkoutToken: "goodtoken", checkoutRevision: 1 };
const entry = {
  ...auth, evidenceType: "dispatch_country", sourceKind: "cj_supplier_message",
  evidenceValue: "Supplier says it may ship from CN", sourceReference: "CJ chat #123",
  variantId: 6,
  approvedForPayment: true, verificationStatus: "verified"
};

(async () => {
  const before = await service.listCJImportEvidence(auth);
  assert.equal(before.records.length, 0);
  assert.equal(before.paymentAllowed, false);

  const saved = await service.addCJImportEvidence(entry);
  assert.equal(saved.record.verificationStatus, "unverified");
  assert.equal(saved.approvedForPayment, false);
  assert.equal(saved.paymentAllowed, false);
  assert.equal(saved.stripePaymentIntentCreated, false);
  assert.equal(saved.supplierOrderCreated, false);
  assert.equal(saved.record.evidenceValue, entry.evidenceValue);
  assert.equal(writes.length, 1);
  assert(writes[0].includes("yearbe_cj_import_evidence"));

  const after = await service.listCJImportEvidence(auth);
  assert.equal(after.records.length, 1);
  assert.equal(after.evidenceVerificationStatus, "unverified");
  await assert.rejects(service.addCJImportEvidence({ ...entry, variantId: 999 }),
    /Evidence variant is not in this checkout/);
  await assert.rejects(service.addCJImportEvidence({ ...entry, sourceReference: "sk_test_mock" }),
    /Do not store credentials/);
  await assert.rejects(service.addCJImportEvidence({ ...entry, evidenceType: "approve_payment" }),
    /Unknown evidence/);
  await assert.rejects(service.addCJImportEvidence({ ...entry, checkoutToken: "wrong" }),
    /Bad token/);
  selectedRevision = 2;
  await assert.rejects(service.addCJImportEvidence(entry), /fresh valid supplier quote/);
  selectedRevision = 1;
  expired = true;
  await assert.rejects(service.listCJImportEvidence(auth), /fresh valid supplier quote/);
  expired = false;
  process.env.NODE_ENV = "production";
  await assert.rejects(service.listCJImportEvidence(auth), /unavailable outside local test mode/);
  console.log("Passed: auth, revision, expiry, input checks, unverified-only evidence, no payment/order DB writes");
})().catch(e => { console.error(e); process.exitCode = 1; });
