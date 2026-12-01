
"use strict";

const pool = require("../database/db");
const { cjRequest } = require("./cjApi");

// PREVIEW ONLY. These percentages are illustrative business assumptions,
// not a tax assessment or a guaranteed margin.
const TARGET_MARGIN = 0.30;
const PAYMENT_FEE_RATE = 0.0515;
const FIXED_PAYMENT_FEE = 0.20;
const INVENTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const COST_MAX_AGE_MS = 72 * 60 * 60 * 1000;

function iso2(value) {
  if (typeof value !== "string" || !/^[A-Za-z]{2}$/.test(value.trim())) {
    throw new Error("Invalid country code");
  }
  return value.trim().toUpperCase();
}

function currentEnough(date, maximumAgeMs) {
  const when = new Date(date).getTime();
  const age = Date.now() - when;
  return Number.isFinite(when) && age >= 0 && age <= maximumAgeMs;
}

function stockNumber(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function classifyStock(rows, origin, quantity) {
  if (!Array.isArray(rows)) {
    throw new Error("Inventory format not recognised; refresh inventory");
  }

  let warehouseCandidate = false;
  let factoryCandidate = false;

  for (const row of rows) {
    if (!row || String(row.countryCode || "").toUpperCase() !== origin) {
      continue;
    }

    // Do NOT use totalInventory here: it may include factory stock.
    const warehouseUnits = stockNumber(row.cjInventory);
    const verifiedWarehouse = row.verifiedWarehouse === 1 || row.verifiedWarehouse === "1";
    const subStocks = Array.isArray(row.stock) ? row.stock : [];
    const validSubStock = subStocks.length === 0 || subStocks.some(
      sub => (stockNumber(sub?.inventory) ?? -1) >= quantity
    );

    if (verifiedWarehouse && warehouseUnits !== null &&
        warehouseUnits >= quantity && validSubStock) {
      warehouseCandidate = true;
    }

    // Factory quantities are sourcing leads, NOT confirmed warehouse stock.
    // For now, model CJ factory-procurement previews from China only.
    if (origin === "CN" && (stockNumber(row.factoryInventory) ?? 0) >= quantity) {
      factoryCandidate = true;
    }
  }

  return { warehouseCandidate, factoryCandidate };
}

function unwrapFreight(response) {
  if (Array.isArray(response)) return response; // Existing cjRequest wrapper
  if (!response || typeof response !== "object" ||
      response.result === false || response.success === false ||
      (response.code != null && Number(response.code) !== 200)) {
    throw new Error("CJ freight quotation unavailable");
  }
  if (Array.isArray(response.data)) return response.data; // CJ API envelope
  throw new Error("Invalid CJ freight response");
}

function chooseFreight(response, preferredMethod) {
  const options = unwrapFreight(response)
    .filter(option => {
      if (!option || typeof option.logisticName !== "string" ||
          !option.logisticName.trim()) return false;
      const charge = option.totalPostageFee ?? option.logisticPrice;
      return charge !== null && charge !== "" &&
        Number.isFinite(Number(charge)) && Number(charge) >= 0;
    })
    .sort((a, b) =>
      Number(a.totalPostageFee ?? a.logisticPrice) -
      Number(b.totalPostageFee ?? b.logisticPrice)
    );

  if (!options.length) throw new Error("No shipping options available");

  const chosen = preferredMethod
    ? options.find(o => o.logisticName === preferredMethod)
    : options[0];

  if (!chosen) throw new Error("Requested shipping method unavailable");

  return {
    method: chosen.logisticName,
    transitTime: chosen.logisticAging ?? null,
    shippingUSD: Number(chosen.totalPostageFee ?? chosen.logisticPrice),
    chargeBasis: chosen.totalPostageFee != null
      ? "totalPostageFee"
      : "logisticPrice",
  };
}

async function getProductQuote({
  sku,
  variantId = null,
  destination = "GB",
  quantity = 1,
  preferredMethod = "",
  origin = "CN",
  postcode = "",
  // Existing local CJ preview still uses database/db.js. Public
  // browsing explicitly injects its separate read-only yearbe_live pool.
  dbPool = pool
} = {}) {
  destination = iso2(destination);
  origin = iso2(origin);

  if (typeof sku !== "string" || !sku.trim() || sku.length > 100) {
    throw new Error("Valid SKU required");
  }
  if (variantId !== null &&
      (!Number.isSafeInteger(variantId) || variantId < 1)) {
    throw new Error("Invalid variant ID");
  }
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20) {
    throw new Error("Quantity must be between 1 and 20");
  }
  if (typeof preferredMethod !== "string" || preferredMethod.length > 100 ||
      typeof postcode !== "string" || postcode.length > 30) {
    throw new Error("Invalid delivery information");
  }
  if (!dbPool || typeof dbPool.query !== "function") {
    throw new Error("Quotation database unavailable");
  }

  const result = await dbPool.query(`
    SELECT
      v.cj_variant_id,
      v.sku,
      v.cost_gbp,
      v.usd_to_gbp_rate,
      v.warehouse_inventory,
      v.stock_checked_at,
      v.cost_gbp_updated_at,
      p.name
    FROM cj_variants v
    JOIN cj_products p ON p.id = v.product_id
    WHERE v.sku = $1
      AND ($2::integer IS NULL OR v.id = $2)
      AND p.status = 'draft'
    LIMIT 1
  `, [sku.trim(), variantId]);

  if (!result.rows.length) throw new Error("Product variant not found");
  const variant = result.rows[0];
  if (!variant.cj_variant_id) throw new Error("CJ variant identity unavailable");

  const unitCostGBP = Number(variant.cost_gbp);
  const usdToGbpRate = Number(variant.usd_to_gbp_rate);
  if (!Number.isFinite(unitCostGBP) || unitCostGBP <= 0 ||
      !Number.isFinite(usdToGbpRate) || usdToGbpRate <= 0) {
    throw new Error("Invalid supplier cost or exchange rate");
  }
  if (!currentEnough(variant.stock_checked_at, INVENTORY_MAX_AGE_MS)) {
    throw new Error("Inventory needs refreshing");
  }
  if (!currentEnough(variant.cost_gbp_updated_at, COST_MAX_AGE_MS)) {
    throw new Error("GBP costs need refreshing");
  }

  const stock = classifyStock(variant.warehouse_inventory, origin, quantity);
  if (!stock.warehouseCandidate && !stock.factoryCandidate) {
    throw new Error("No qualifying warehouse or factory stock reported for this origin");
  }

  const fulfilmentMode = stock.warehouseCandidate
    ? "warehouse_candidate"
    : "factory_procurement_preview";

  // CJ trial freight is a shipping estimate, NOT dispatch allocation or tax
  // clearance. Products sourced from factories must still be procured by CJ.
  const shippingResponse = await cjRequest(
    "/logistic/freightCalculate",
    "POST",
    {
      startCountryCode: origin,
      endCountryCode: destination,
      ...(postcode.trim() ? { zip: postcode.trim() } : {}),
      products: [{ quantity, vid: String(variant.cj_variant_id) }]
    }
  );
  const freight = chooseFreight(shippingResponse, preferredMethod.trim());

  const supplierCostGBP = Math.round(unitCostGBP * quantity * 100) / 100;
  const shippingCostGBP = Math.round(freight.shippingUSD * usdToGbpRate * 100) / 100;
  const totalCostGBP = supplierCostGBP + shippingCostGBP;
  const denominator = 1 - TARGET_MARGIN - PAYMENT_FEE_RATE;
  const sellingPriceGBP = Math.ceil(
    (totalCostGBP + FIXED_PAYMENT_FEE) / denominator * 100
  ) / 100;
  if (![supplierCostGBP, shippingCostGBP, totalCostGBP, sellingPriceGBP]
      .every(v => Number.isFinite(v) && v >= 0 && v < 1_000_000)) {
    throw new Error("Calculated price is invalid");
  }
  const estimatedPaymentFeeGBP = sellingPriceGBP * PAYMENT_FEE_RATE + FIXED_PAYMENT_FEE;
  const estimatedContributionGBP = sellingPriceGBP - totalCostGBP - estimatedPaymentFeeGBP;
  const gbp = value => value.toFixed(2);

  return {
    product: variant.name,
    sku: variant.sku,
    quantity,
    origin,
    destination,
    currency: "GBP",
    shippingMethod: freight.method,
    transitTime: freight.transitTime,
    supplierCostGBP: gbp(supplierCostGBP),
    shippingCostGBP: gbp(shippingCostGBP),
    totalCostGBP: gbp(totalCostGBP),
    estimatedPaymentFeeGBP: gbp(estimatedPaymentFeeGBP),
    sellingPriceGBP: gbp(sellingPriceGBP),
    estimatedContributionGBP: gbp(estimatedContributionGBP),
    estimatedMargin: (estimatedContributionGBP / sellingPriceGBP * 100).toFixed(2) + "%",

    fulfilmentMode,
    requiresProcurement: fulfilmentMode === "factory_procurement_preview",
    warehouseStockCandidate: stock.warehouseCandidate,
    factoryStockCandidate: stock.factoryCandidate,
    supplierAvailabilityConfirmed: false,
    dispatchOriginConfirmed: false,
    inventoryReserved: false,
    shippingQuoteType: "CJ trial estimate",
    shippingChargeBasis: freight.chargeBasis,
    shippingAndImportFeesVerified: false,
    finalRetailTaxVerified: false,
    finalCustomerPayablePence: null,
    quoteStatus: "provisional",
    blockers: [
      "This is a provisional product and freight estimate, not a payable checkout total.",
      ...(fulfilmentMode === "factory_procurement_preview"
        ? ["Factory stock is a procurement indication only; CJ has not reserved or confirmed supply."]
        : ["Warehouse stock is a candidate only; dispatch allocation is not confirmed."]),
      "Shipping origin, delivery charges, customs responsibilities and retail VAT are not verified for the final order.",
      ...(freight.chargeBasis === "logisticPrice"
        ? ["CJ returned logisticPrice without totalPostageFee; additional freight-related fees may be excluded."]
        : [])
    ],
    readOnly: true,
    previewOnly: true,
    readyForPayment: false,
    paymentAllowed: false,
    stripePaymentIntentCreated: false,
    supplierOrderCreated: false
  };
}

module.exports = { getProductQuote };
