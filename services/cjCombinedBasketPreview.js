"use strict";

// A SINGLE multi-product CJ freight trial. Preview only, never a checkout price.
// Supplier freight trial does not establish that the items can be packed together.
const { cjRequest } = require("./cjApi");
const AGE_24H = 24 * 3600000;
const AGE_72H = 72 * 3600000;
const DENOMINATOR = 1 - 0.30 - 0.0515;
const MONEY = /^(0|[1-9]\d*)(?:\.\d{1,6})?$/;

function fresh(value, age) {
  const timestamp = new Date(value).getTime();
  const delta = Date.now() - timestamp;
  return Number.isFinite(delta) && delta >= 0 && delta <= age;
}
function validAmount(value) {
  return value !== null && value !== undefined &&
    MONEY.test(String(value)) && Number.isFinite(Number(value)) &&
    Number(value) >= 0 && Number(value) < 1000000;
}
// PostgreSQL NUMERIC may preserve trailing decimal zeros (e.g. 0.76938000).
// Currency rates are not monetary amounts: validate the numeric range rather
// than imposing the six-decimal-place restriction used for supplier fees.
function validExchangeRate(value) {
  if (typeof value !== "string" && typeof value !== "number") return false;
  if (!/^(?:0|[1-9]\\d*)(?:\\.\\d+)?$/.test(String(value))) return false;
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 && rate < 2;
}
function availableFromChina(raw, qty) {
  if (!Array.isArray(raw)) return false;
  return raw.some(entry =>
    entry && entry.countryCode === "CN" &&
    (
      (Number.isSafeInteger(entry.factoryInventory) &&
       entry.factoryInventory >= qty) ||
      ((entry.verifiedWarehouse === 1 || entry.verifiedWarehouse === "1") &&
       Number.isSafeInteger(entry.cjInventory) &&
       entry.cjInventory >= qty &&
       (!Array.isArray(entry.stock) || !entry.stock.length ||
         entry.stock.some(s => Number.isSafeInteger(s?.inventory) && s.inventory >= qty)))
    )
  );
}

async function combinedBasketPreview({
  items, destination, postcode, dbPool, requester = cjRequest
}) {
  if (!Array.isArray(items) || items.length < 2 || items.length > 5 ||
      !/^[A-Z]{2}$/.test(destination) ||
      typeof postcode !== "string" || postcode.length > 20 ||
      (destination === "GB" && !postcode.trim()) ||
      (postcode.trim() && !/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(postcode.trim())) ||
      items.some(i => !i || !Number.isSafeInteger(i.variantId) ||
        i.variantId < 1 || !Number.isSafeInteger(i.quantity) ||
        i.quantity < 1 || i.quantity > 20 ||
        typeof i.shippingMethod !== "string" ||
        !i.shippingMethod.trim() || i.shippingMethod.length > 100) ||
      new Set(items.map(i => i.variantId)).size !== items.length ||
      new Set(items.map(i => i.shippingMethod.trim())).size !== 1) {
    throw new Error("Combined freight trial requires 2-5 distinct variants sharing a shipping method and destination.");
  }
  const ids = items.map(i => i.variantId);
  const result = await dbPool.query(
    "SELECT v.id, v.cj_variant_id, v.cost_gbp, v.usd_to_gbp_rate, " +
    "v.warehouse_inventory, v.stock_checked_at, v.cost_gbp_updated_at, " +
    "v.variant_availability_state, v.variant_availability_checked_at, " +
    "p.status, p.availability_state, p.availability_checked_at, " +
    "p.variants_synced_at, p.inventory_synced_at " +
    "FROM cj_variants v JOIN cj_products p ON p.id=v.product_id " +
    "WHERE v.id=ANY($1::integer[])",
    [ids]
  );
  if (result.rows.length !== items.length) {
    throw new Error("A CJ variant is unavailable");
  }
  const records = new Map(result.rows.map(r => [r.id, r]));
  let supplierPence = 0;
  let currencyRate = null;
  const products = [];
  for (const item of items) {
    const r = records.get(item.variantId);
    // Report the exact failed safety gate in backend logs; no personal data,
    // credentials or supplier pricing are exposed in these errors.
    const checks = [
      ["record missing", Boolean(r)],
      ["product not draft", r?.status === "draft"],
      ["product unavailable", r?.availability_state === "found"],
      ["variant unavailable", r?.variant_availability_state === "found"],
      ["supplier variant identity missing", Boolean(r?.cj_variant_id)],
      ["product availability stale", fresh(r?.availability_checked_at, AGE_24H)],
      ["variant sync stale", fresh(r?.variants_synced_at, AGE_24H)],
      ["product inventory sync stale", fresh(r?.inventory_synced_at, AGE_24H)],
      ["variant availability stale", fresh(r?.variant_availability_checked_at, AGE_24H)],
      ["variant stock stale", fresh(r?.stock_checked_at, AGE_24H)],
      ["GBP cost stale", fresh(r?.cost_gbp_updated_at, AGE_72H)],
      ["GBP supplier cost invalid", validAmount(r?.cost_gbp) && Number(r?.cost_gbp) > 0],
      ["USD/GBP exchange rate invalid", validExchangeRate(r?.usd_to_gbp_rate)],
      ["no eligible China sourcing stock", availableFromChina(r?.warehouse_inventory, item.quantity)]
    ];
    const failed = checks.filter(([, passed]) => !passed).map(([reason]) => reason);
    if (failed.length) {
      throw new Error("CJ variant " + item.variantId +
        " failed combined quote safety checks: " + failed.join("; "));
    }
    const rate = Number(r.usd_to_gbp_rate);
    if (currencyRate !== null &&
        Math.abs(currencyRate - rate) / Math.max(currencyRate, rate) > 0.01) {
      throw new Error("Basket variants have materially inconsistent GBP exchange rates");
    }
    // Use the more conservative of the recent stored rates for shared freight.
    // Product supplier costs are already converted and checked individually.
    currencyRate = currencyRate === null ? rate : Math.max(currencyRate, rate);
    supplierPence += Math.round(Number(r.cost_gbp) * 100) * item.quantity;
    products.push({ vid: String(r.cj_variant_id), quantity: item.quantity });
  }
  const options = await requester("/logistic/freightCalculate", "POST", {
    startCountryCode: "CN",
    endCountryCode: destination,
    ...(postcode.trim() ? { zip: postcode.trim() } : {}),
    products
  });
  // Mirror the already-established single-product freight parser:
  // CJ clients may return the options as an array or a { data: [] } wrapper.
  const freightOptions = Array.isArray(options)
    ? options
    : (options && typeof options === "object" &&
       options.result !== false && options.success !== false &&
       (options.code == null || Number(options.code) === 200) &&
       Array.isArray(options.data))
      ? options.data
      : null;
  if (!freightOptions) {
    throw new Error("CJ combined freight response format is invalid");
  }
  const shippingMethod = items[0].shippingMethod.trim();
  const match = freightOptions.find(o => o && o.logisticName === shippingMethod);
  if (!match) throw new Error("Selected shipping method unavailable for the complete basket");
  // Do not treat a missing/blank fee as zero.
  const shippingRaw = match.totalPostageFee ?? match.logisticPrice;
  if (!validAmount(shippingRaw)) throw new Error("Combined freight trial has no valid fee");
  const shippingGBP = Math.round(Number(shippingRaw) * currencyRate * 100);
  const costsPence = supplierPence + shippingGBP;
  const estimatedPence = Math.ceil((costsPence / 100 + 0.20) / DENOMINATOR * 100);
  if (!Number.isSafeInteger(estimatedPence) || estimatedPence < 1 ||
      estimatedPence > 100000000) {
    throw new Error("Combined estimate is outside the allowed range");
  }
  return {
    success: true,
    previewOnly: true,
    quoteStatus: "provisional",
    paymentAllowed: false,
    readyForPayment: false,
    finalCustomerPayablePence: null,
    finalRetailTaxVerified: false,
    combinedFreightTrialAvailable: true,
    combinedFreightVerified: false,
    parcelConsolidationConfirmed: false,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false,
    destination,
    postcode: postcode.trim().toUpperCase(),
    currency: "GBP",
    shippingMethod,
    transitTime: match.logisticAging ?? null,
    estimatedTotalGBP: (estimatedPence / 100).toFixed(2),
    checkedAt: new Date().toISOString(),
    message: "Single CJ multi-item freight trial. Shared packaging, DDP applicability, UK retail VAT and final customer total are unverified. Payment remains disabled."
  };
}
module.exports = { combinedBasketPreview };
