
"use strict";
// Offline test: no real PostgreSQL, Stripe or CJ connection is used.
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

process.env.NODE_ENV = "development";
process.env.YEARBE_CATALOGUE_PREVIEW = "1";
process.env.STRIPE_SECRET_KEY = "sk_test_mock_only";

let currentRevision = 1;
let expired = false;
const writes = [];
const saved = [];
const variantData = [
  { variant_id: 6, product_id: 2, sku: "CJYD370592001AZ", product_name: "Scarf" },
  { variant_id: 99, product_id: 3, sku: "OTHER-ITEM", product_name: "Other product" }
];
const sessions = {
  first: [{ variantId: 6, quantity: 2, shippingMethod: "CJPacket Ordinary" }],
  second: [{ variantId: 6, quantity: 1, shippingMethod: "CJPacket Ordinary" }],
  unrelated: [{ variantId: 99, quantity: 1, shippingMethod: "Different Courier" }]
};

class CheckoutSessionError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
const client = {
  async query(sql, args = []) {
    const q = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(q)) return { rows: [] };
    if (q.includes("FROM yearbe_cj_checkout_sessions")) {
      if (!sessions[args[0]] || args[1] !== "hash") return { rows: [] };
      return { rows: [{
        checkout_id: args[0], revision: currentRevision,
        status: "preview_validated", preview_only: true,
        payment_allowed: false, currency: "GBP", amount_pence: 1948,
        checkout_request: { destination: "GB", items: sessions[args[0]] },
        validation_snapshot: { success: true, validated: true, totalGBP: "19.48" },
        not_expired: !expired
      }] };
    }
    if (q.includes("FROM cj_variants v")) {
      return { rows: variantData.filter(r => args[0].includes(r.variant_id)) };
    }
    if (q.includes("COUNT(*)::integer AS total")) {
      const matches = saved.filter(r => r.scope_type === args[0] &&
        r.product_id === args[1] && r.variant_id === args[2] &&
        r.shipping_method === args[3] && r.destination_country === args[4]);
      return { rows: [{ total: matches.length }] };
    }
    if (q.startsWith("INSERT INTO yearbe_cj_product_evidence")) {
      writes.push(q);
      const row = {
        id: saved.length + 1, scope_type: args[0], product_id: args[1],
        variant_id: args[2], shipping_method: args[3],
        destination_country: args[4], evidence_type: args[5],
        evidence_value: args[6], source_kind: args[7],
        source_reference: args[8], source_date: args[9], note: args[10],
        verification_status: "unverified", recorded_at: new Date()
      };
      saved.push(row);
      return { rows: [row] };
    }
    if (q.includes("FROM yearbe_cj_product_evidence e")) {
      const [country, variantIds, productIds, methods] = args;
      const rows = saved.filter(r => r.destination_country === country && (
        (r.scope_type === "variant" && variantIds.includes(r.variant_id)) ||
        (r.scope_type === "product" && productIds.includes(r.product_id)) ||
        (r.scope_type === "shipping_service" && methods.includes(r.shipping_method))
      ));
      return { rows };
    }
    throw new Error(`Unexpected SQL: ${q}`);
  },
  release() {}
};

const realLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (parent?.filename.endsWith(`${path.sep}cjProductEvidenceLibrary.js`)) {
    if (request === "../database/db") return { connect: async () => client };
    if (request === "./cjCheckoutSessions") return {
      CheckoutSessionError,
      getCheckoutAccess(body) {
        if (body.checkoutToken !== "testtoken") {
          throw new CheckoutSessionError("Invalid checkout token", 401);
        }
        return { checkoutId: body.checkoutId, tokenHash: "hash" };
      }
    };
  }
  return realLoad.call(this, request, parent, isMain);
};
const library = require("../services/cjProductEvidenceLibrary");
Module._load = realLoad;

const auth = checkoutId => ({
  checkoutId, checkoutRevision: 1, checkoutToken: "testtoken"
});

(async () => {
  const first = await library.listCJProductEvidence(auth("first"));
  assert.equal(first.records.length, 0);
  assert.equal(first.readyForPayment, false);

  const shipping = await library.addCJProductEvidence({
    ...auth("first"), scopeType: "shipping_service",
    shippingMethod: "CJPacket Ordinary", evidenceType: "delivery_terms",
    evidenceValue: "CJ says UK DDP is generally available; order not confirmed",
    sourceKind: "cj_supplier_message", sourceReference: "CJ email 2026-11-25",
    sourceDate: "2026-11-25", note: "General guidance only",
    verificationStatus: "verified", paymentAllowed: true
  });
  assert.equal(shipping.record.verificationStatus, "unverified");
  assert.equal(shipping.approvedForPayment, false);
  assert.equal(shipping.paymentAllowed, false);
  assert.equal(shipping.stripePaymentIntentCreated, false);
  assert.equal(shipping.supplierOrderCreated, false);

  const variant = await library.addCJProductEvidence({
    ...auth("first"), scopeType: "variant", variantId: 6,
    evidenceType: "hs_code", evidenceValue: "HS code has not been confirmed",
    sourceKind: "operator_note", sourceReference: "Development note"
  });
  assert.equal(variant.record.productId, 2);
  assert.equal(variant.record.variantId, 6);

  const second = await library.listCJProductEvidence(auth("second"));
  assert.equal(second.records.length, 2,
    "New checkout should see persistent matching evidence");
  const unrelated = await library.listCJProductEvidence(auth("unrelated"));
  assert.equal(unrelated.records.length, 0,
    "Unrelated products and shipping services must not inherit claims");

  await assert.rejects(library.addCJProductEvidence({
    ...auth("first"), scopeType: "variant", variantId: 99,
    evidenceType: "hs_code", evidenceValue: "test",
    sourceKind: "operator_note", sourceReference: "note"
  }), /not in the authenticated checkout/);

  await assert.rejects(library.addCJProductEvidence({
    ...auth("first"), scopeType: "shipping_service",
    shippingMethod: "Not a valid service", evidenceType: "delivery_terms",
    evidenceValue: "test", sourceKind: "operator_note", sourceReference: "note"
  }), /not in this checkout/);

  await assert.rejects(library.addCJProductEvidence({
    ...auth("first"), scopeType: "shipping_service",
    shippingMethod: "CJPacket Ordinary", evidenceType: "delivery_terms",
    evidenceValue: "sk_live_ABCDEF12345", sourceKind: "operator_note",
    sourceReference: "note"
  }), /Do not store credentials/);

  await assert.rejects(library.listCJProductEvidence({
    ...auth("first"), checkoutToken: "wrong"
  }), /Invalid checkout token/);
  currentRevision = 2;
  await assert.rejects(library.listCJProductEvidence(auth("first")),
    /fresh, valid preview checkout/);
  currentRevision = 1;
  expired = true;
  await assert.rejects(library.listCJProductEvidence(auth("first")),
    /fresh, valid preview checkout/);
  expired = false;
  process.env.NODE_ENV = "production";
  await assert.rejects(library.listCJProductEvidence(auth("first")),
    /local test mode only/);

  assert.equal(writes.length, 2);
  assert(writes.every(sql => sql.includes("INSERT INTO yearbe_cj_product_evidence")));
  console.log("PASS: reuse across checkouts, scope isolation, token/revision/expiry, unverified-only, no payment/order writes");
})().catch(error => { console.error(error); process.exitCode = 1; });
