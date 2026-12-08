"use strict";

// Public, read-only order readiness. Never enables payment or supplier orders.
// Do not trust browser prices, origin, VAT assertions, or warehouse counts.
const AGE_24 = 24 * 3600000;
const AGE_72 = 72 * 3600000;

function fresh(timestamp, maxAge) {
  if (!timestamp) return false;
  const delta = Date.now() - new Date(timestamp).getTime();
  return Number.isFinite(delta) && delta >= 0 && delta <= maxAge;
}

function warehouseStatus(rows, quantity) {
  if (!Array.isArray(rows)) return false;
  return rows.some(row => row && row.countryCode === "CN" &&
    (row.verifiedWarehouse === 1 || row.verifiedWarehouse === "1") &&
    Number.isSafeInteger(row.cjInventory) && row.cjInventory >= quantity &&
    (!Array.isArray(row.stock) || row.stock.length === 0 ||
      row.stock.some(s => Number.isSafeInteger(s?.inventory) && s.inventory >= quantity)));
}

function validateSelection({ items, destination, postcode }) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 5 ||
      !items.every(i => i && Number.isSafeInteger(i.variantId) &&
        i.variantId > 0 && i.variantId <= 2147483647 &&
        Number.isSafeInteger(i.quantity) && i.quantity > 0 && i.quantity <= 20) ||
      new Set(items.map(i => i.variantId)).size !== items.length ||
      destination !== "GB" || typeof postcode !== "string" ||
      postcode.length > 20 || !/^(?!BT|JE|GY|IM)(?:GIR\s?0AA|[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})$/i.test(postcode.trim())) {
    throw new Error("Order readiness currently supports 1-5 distinct variants for a Great Britain postcode.");
  }
}

async function inspectOrderReadiness({ items, destination, postcode, dbPool }) {
  validateSelection({ items, destination, postcode });
  const query = await dbPool.query(
    "SELECT v.id, v.sku, v.cj_variant_id, v.warehouse_inventory, " +
    "v.cost_gbp, v.usd_to_gbp_rate, v.cost_gbp_updated_at, " +
    "v.stock_checked_at, v.variant_availability_state, " +
    "v.variant_availability_checked_at, p.status, p.availability_state, " +
    "p.availability_checked_at, p.variants_synced_at, p.inventory_synced_at " +
    "FROM cj_variants v JOIN cj_products p ON p.id=v.product_id " +
    "WHERE v.id=ANY($1::integer[])",
    [items.map(i => i.variantId)]
  );
  const byId = new Map(query.rows.map(r => [r.id, r]));
  const lines = items.map(item => {
    const r = byId.get(item.variantId);
    const blockers = [];
    if (!r || r.status !== "draft" || !r.cj_variant_id || !r.sku ||
        r.availability_state !== "found" ||
        r.variant_availability_state !== "found") {
      blockers.push("CATALOGUE_AVAILABILITY_UNCONFIRMED");
    }
    if (!r || !fresh(r.availability_checked_at, AGE_24) ||
        !fresh(r.variants_synced_at, AGE_24) ||
        !fresh(r.inventory_synced_at, AGE_24) ||
        !fresh(r.variant_availability_checked_at, AGE_24) ||
        !fresh(r.stock_checked_at, AGE_24)) {
      blockers.push("INVENTORY_OR_VARIANT_DATA_STALE");
    }
    if (!r || !fresh(r.cost_gbp_updated_at, AGE_72) ||
        !Number.isFinite(Number(r.cost_gbp)) || Number(r.cost_gbp) <= 0 ||
        !Number.isFinite(Number(r.usd_to_gbp_rate)) ||
        Number(r.usd_to_gbp_rate) <= 0) {
      blockers.push("SUPPLIER_COST_NOT_CURRENT");
    }
    if (!r || !warehouseStatus(r.warehouse_inventory, item.quantity)) {
      blockers.push("VERIFIED_CJ_WAREHOUSE_STOCK_NOT_CONFIRMED");
    }
    return { variantId: item.variantId, quantity: item.quantity,
      eligibleForReleaseReview: blockers.length === 0,
      blockers };
  });

  // These release dependencies cannot be established by a freight trial or
  // supplier stock snapshot; the public endpoint must always fail closed.
  const releaseBlockers = [
    "WAREHOUSE_DISPATCH_ALLOCATION_NOT_CONFIRMED",
    "ACTUAL_CONSIGNMENT_AND_DELIVERY_TERMS_NOT_CONFIRMED",
    "UK_VAT_ACCOUNTING_AND_FINAL_TAX_NOT_APPROVED",
    "FINAL_CUSTOMER_PAYABLE_TOTAL_NOT_VERIFIED",
    "PRODUCTION_ORDER_LEDGER_AND_FULFILMENT_NOT_RELEASED"
  ];
  return {
    success: true,
    previewOnly: true,
    orderPlacementEnabled: false,
    paymentAllowed: false,
    supplierOrderCreated: false,
    finalCustomerPayablePence: null,
    destination: "GB",
    checkedAt: new Date().toISOString(),
    lines, releaseBlockers,
    message: "Readiness inspection only. This does not reserve stock, approve a VAT treatment, collect payment or send an order to CJ."
  };
}

module.exports = { inspectOrderReadiness };
