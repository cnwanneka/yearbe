
"use strict";

const pool = require("../database/db");
const { cjRequest } = require("./cjApi");
const { getProductQuote } = require("./cjPricing");

const MAX_ITEMS = 5;
const ORIGIN = "CN";
const SYNCHRONISATION_LOCK_KEY = 81001;
const CJ_REQUEST_PAUSE_MS = 1500;
const INVENTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const COST_MAX_AGE_MS = 72 * 60 * 60 * 1000;

const SUPPORTED_DESTINATIONS = [
  "GB", "US", "CA", "AU",
  "DE", "FR", "NG", "IN", "ZA"
];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class CheckoutValidationError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.name = "CheckoutValidationError";
    this.status = status;
  }
}

function positiveNumber(value) {
  if (value == null || value === "" ||
      !["number", "string"].includes(typeof value)) {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function sufficientStock(value, quantity) {
  if (value == null || value === "" ||
      !["number", "string"].includes(typeof value)) {
    return false;
  }
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= quantity;
}

function recentTimestamp(value, maxAgeMs, now) {
  if (!value) return false;
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time <= now && now - time <= maxAgeMs;
}

function getInventoryDecision(warehouses, quantity) {
  if (!Array.isArray(warehouses)) return null;

  const originWarehouses = warehouses.filter(row =>
    typeof row?.countryCode === "string" &&
    row.countryCode.trim().toUpperCase() === ORIGIN
  );

  // Never infer warehouse availability from totalInventory.
  const cjWarehouse = originWarehouses.find(row => {
    if (String(row.verifiedWarehouse) !== "1" ||
        !sufficientStock(row.cjInventory, quantity)) {
      return false;
    }

    const subStocks = Array.isArray(row.stock) ? row.stock : [];
    return subStocks.length === 0 || subStocks.some(sub =>
      sufficientStock(sub?.inventory, quantity)
    );
  });

  if (cjWarehouse) {
    return {
      stockSource: "cj_warehouse",
      inventoryVerified: true,
      verifiedWarehouse: 1,
      requiresProcurement: false,
      conditional: false,
      processingTimeDays: { min: 1, max: 2 },
      procurementWarning: null
    };
  }

  // Factory stock never proves that the supplier will fulfil an order.
  const factory = originWarehouses.find(row =>
    ["1", "2"].includes(String(row.verifiedWarehouse)) &&
    sufficientStock(row.factoryInventory, quantity)
  );

  if (factory) {
    const status = Number(factory.verifiedWarehouse);

    return {
      stockSource: "factory",
      inventoryVerified: false,
      verifiedWarehouse: status,
      requiresProcurement: true,
      conditional: true,
      processingTimeDays: { min: 3, max: 5 },
      procurementWarning:
        "Factory inventory is a supplier-reported sourcing indication, " +
        "not reserved or independently confirmed. " +
        "Supplier procurement is required and processing may take " +
        "3-5 days or longer. Availability is not guaranteed. " +
        "Payment remains disabled."
    };
  }

  return null;
}

function quotePence(quote, variant, quantity, destination, method, stock) {
  const mode = stock.stockSource === "cj_warehouse"
    ? "warehouse_candidate"
    : "factory_procurement_preview";

  if (
    !quote ||
    quote.readOnly !== true ||
    quote.previewOnly !== true ||
    quote.quoteStatus !== "provisional" ||
    quote.readyForPayment !== false ||
    quote.paymentAllowed !== false ||
    quote.inventoryReserved !== false ||
    quote.stripePaymentIntentCreated !== false ||
    quote.supplierOrderCreated !== false ||
    quote.finalRetailTaxVerified !== false ||
    quote.shippingAndImportFeesVerified !== false ||
    quote.finalCustomerPayablePence !== null ||
    quote.supplierAvailabilityConfirmed !== false ||
    quote.dispatchOriginConfirmed !== false ||
    quote.sku !== variant.sku ||
    quote.quantity !== quantity ||
    quote.origin !== ORIGIN ||
    quote.destination !== destination ||
    quote.currency !== "GBP" ||
    quote.shippingMethod !== method ||
    quote.fulfilmentMode !== mode ||
    quote.requiresProcurement !== stock.requiresProcurement ||
    quote.warehouseStockCandidate !== (mode === "warehouse_candidate") ||
    (mode === "factory_procurement_preview" && quote.factoryStockCandidate !== true) ||
    typeof quote.sellingPriceGBP !== "string" ||
    !/^(0|[1-9]\d*)\.\d{2}$/.test(quote.sellingPriceGBP)
  ) {
    throw new CheckoutValidationError(
      "Supplier stock or pricing evidence changed. Refresh inventory and revalidate the basket.",
      409
    );
  }

  const pennies = Number(quote.sellingPriceGBP.replace(".", ""));

  if (!Number.isSafeInteger(pennies) || pennies <= 0) {
    throw new CheckoutValidationError("Invalid provisional selling price", 422);
  }

  return pennies;
}

async function validateCJCheckout({ items, destination, postcode = "" } = {}) {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) {
    throw new CheckoutValidationError(
      `Basket must contain between 1 and ${MAX_ITEMS} items`, 400
    );
  }

  if (!SUPPORTED_DESTINATIONS.includes(destination)) {
    throw new CheckoutValidationError("Invalid delivery country", 400);
  }

  if (typeof postcode !== "string" || postcode.length > 20 ||
      !/^[A-Za-z0-9 -]*$/.test(postcode)) {
    throw new CheckoutValidationError("Invalid delivery postcode", 400);
  }

  postcode = postcode.trim();

  if (destination === "GB" && !postcode) {
    throw new CheckoutValidationError("A UK delivery postcode is required", 400);
  }

  const seenVariants = new Set();

  for (const item of items) {
    if (
      !item ||
      !Number.isSafeInteger(item.variantId) ||
      item.variantId < 1 ||
      item.variantId > 2147483647 ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 20 ||
      typeof item.shippingMethod !== "string" ||
      !item.shippingMethod.trim() ||
      item.shippingMethod.length > 120
    ) {
      throw new CheckoutValidationError("Invalid basket item", 400);
    }

    if (seenVariants.has(item.variantId)) {
      throw new CheckoutValidationError(
        "Duplicate variant. Combine quantities before validation.", 400
      );
    }

    seenVariants.add(item.variantId);
  }

  let lockClient;
  let advisoryLockHeld = false;
  let destroyConnection = false;

  try {
    lockClient = await pool.connect();

    const lock = await lockClient.query(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [SYNCHRONISATION_LOCK_KEY]
    );

    advisoryLockHeld = lock?.rows?.[0]?.locked === true;

    if (!advisoryLockHeld) {
      throw new CheckoutValidationError(
        "Product synchronisation is running. Please try again later.", 503
      );
    }

    const validatedItems = [];
    let totalPence = 0;

    for (const item of items) {
      const { variantId, quantity, shippingMethod } = item;
      const requestedMethod = shippingMethod.trim();

      // Product identity and cost are loaded from PostgreSQL.
      // Browser-supplied prices, names and stock flags are ignored.
      const result = await lockClient.query(`
        SELECT
          v.id,
          v.cj_variant_id,
          v.sku,
          v.supplier_price_usd,
          v.stock_checked_at,
          v.cost_gbp_updated_at,
          p.variants_synced_at,
          p.cj_product_id,
          p.name
        FROM cj_variants v
        JOIN cj_products p
          ON p.id = v.product_id
        WHERE v.id = $1
          AND p.status = 'draft'
      `, [variantId]);

      if (result.rows.length !== 1) {
        throw new CheckoutValidationError("Product variant not found");
      }

      const variant = result.rows[0];

      if (!variant.sku || !variant.cj_variant_id || !variant.cj_product_id) {
        throw new CheckoutValidationError("Product identity is unavailable");
      }

      const now = Date.now();

      if (!recentTimestamp(
        variant.stock_checked_at, INVENTORY_MAX_AGE_MS, now
      )) {
        throw new CheckoutValidationError("Inventory needs refreshing");
      }

      if (!recentTimestamp(
        variant.cost_gbp_updated_at, COST_MAX_AGE_MS, now
      )) {
        throw new CheckoutValidationError("GBP costs need refreshing");
      }

      const variantTime = new Date(variant.variants_synced_at).getTime();
      const costTime = new Date(variant.cost_gbp_updated_at).getTime();

      if (
        !variant.variants_synced_at ||
        !Number.isFinite(variantTime) ||
        variantTime > now ||
        costTime < variantTime
      ) {
        throw new CheckoutValidationError(
          "GBP costs must be refreshed after variant synchronisation"
        );
      }

      // Recheck product and supplier pricing directly with CJ.
      let details;

      try {
        details = await cjRequest(
          `/product/query?pid=${encodeURIComponent(variant.cj_product_id)}`
        );
      } catch (error) {
        const productNotFound =
          error?.stage === "request" &&
          String(error.cjCode) === "1602001" &&
          (
            error.kind === "api" ||
            (error.kind === "http" && error.httpStatus === 404)
          );

        if (productNotFound) {
          throw new CheckoutValidationError(
            "Product is no longer available from CJ"
          );
        }

        throw error;
      }

      if (
        !details?.pid ||
        String(details.pid) !== String(variant.cj_product_id) ||
        !Array.isArray(details.variants)
      ) {
        throw new CheckoutValidationError(
          "CJ product response is unavailable"
        );
      }

      const matches = details.variants.filter(option =>
        String(option.vid) === String(variant.cj_variant_id)
      );

      if (matches.length !== 1) {
        throw new CheckoutValidationError(
          "Selected product option is unavailable"
        );
      }

      const livePrice = positiveNumber(matches[0].variantSellPrice);
      const storedPrice = positiveNumber(variant.supplier_price_usd);

      if (
        livePrice === null ||
        storedPrice === null ||
        Math.abs(livePrice - storedPrice) > 0.00000001
      ) {
        throw new CheckoutValidationError(
          "Supplier price has changed or is unavailable. Price refresh required."
        );
      }

      await sleep(CJ_REQUEST_PAUSE_MS);

      // Read live CJ stock separately from stored inventory snapshots.
      const stockData = await cjRequest(
        `/product/stock/getInventoryByPid?pid=${encodeURIComponent(
          variant.cj_product_id
        )}`
      );

      if (!Array.isArray(stockData?.variantInventories)) {
        throw new CheckoutValidationError(
          "CJ inventory response is unavailable"
        );
      }

      const matchingInventory = stockData.variantInventories.filter(option =>
        String(option.vid) === String(variant.cj_variant_id)
      );

      if (
        matchingInventory.length !== 1 ||
        !Array.isArray(matchingInventory[0].inventory)
      ) {
        throw new CheckoutValidationError(
          "Selected variant inventory unavailable"
        );
      }

      const stock = getInventoryDecision(
        matchingInventory[0].inventory,
        quantity
      );

      if (!stock) {
        throw new CheckoutValidationError(
          `Insufficient eligible warehouse or factory stock for ${variant.name}`
        );
      }

      await sleep(CJ_REQUEST_PAUSE_MS);

      // Recalculate price and delivery from trusted server-side data.
      let quote;

      try {
        quote = await getProductQuote({
          sku: variant.sku,
          variantId,
          destination,
          quantity,
          preferredMethod: requestedMethod,
          origin: ORIGIN,
          postcode
        });
      } catch (error) {
        const safeErrors = [
          "Inventory needs refreshing",
          "GBP costs need refreshing",
          "Insufficient reported stock",
          "No qualifying warehouse or factory stock reported for this origin",
          "No shipping options available",
          "Requested shipping method unavailable",
          "Invalid supplier cost or exchange rate"
        ];

        if (safeErrors.includes(error.message)) {
          throw new CheckoutValidationError(error.message);
        }

        throw error;
      }

      // Reject any mismatch between the live inventory check
      // and the pricing service's fulfilment and payment flags.
      const pricePence = quotePence(
        quote,
        variant,
        quantity,
        destination,
        requestedMethod,
        stock
      );

      totalPence += pricePence;

      if (!Number.isSafeInteger(totalPence)) {
        throw new CheckoutValidationError("Invalid basket total");
      }

      validatedItems.push({
        variantId,
        title: variant.name,
        sku: variant.sku,
        quantity,
        origin: ORIGIN,
        destination,
        shippingMethod: quote.shippingMethod,
        transitTime: quote.transitTime || null,
        totalGBP: (pricePence / 100).toFixed(2),

        stockSource: stock.stockSource,
        inventoryVerified: stock.inventoryVerified,
        verifiedWarehouse: stock.verifiedWarehouse,
        requiresProcurement: stock.requiresProcurement,
        conditional: stock.conditional,
        processingTimeDays: stock.processingTimeDays,
        procurementWarning: stock.procurementWarning,

        fulfilmentMode: quote.fulfilmentMode,
        quoteStatus: "provisional",
        supplierAvailabilityConfirmed: false,
        inventoryReserved: false,
        dispatchOriginConfirmed: false,
        paymentAllowed: false
      });

      await sleep(CJ_REQUEST_PAUSE_MS);
    }

    const requiresProcurement = validatedItems.some(
      item => item.requiresProcurement
    );

    const conditional = validatedItems.some(item => item.conditional);

    const warnings = validatedItems
      .filter(item => item.procurementWarning)
      .map(item => ({
        variantId: item.variantId,
        title: item.title,
        message: item.procurementWarning
      }));

    return {
      success: true,
      validated: true,
      previewOnly: true,

      // These values always remain blocked.
      paymentAllowed: false,
      readyForPayment: false,
      stripePaymentIntentCreated: false,
      supplierOrderCreated: false,
      inventoryReserved: false,
      finalRetailTaxVerified: false,
      finalCustomerPayablePence: null,

      quoteStatus: "provisional",
      conditional,
      requiresProcurement,

      currency: "GBP",
      destination,
      items: validatedItems,
      warnings,

      totalGBP: (totalPence / 100).toFixed(2),
      validatedAt: new Date().toISOString(),

      blockers: [
        "This is a provisional basket estimate, not an amount authorised for payment.",
        "Supplier availability, actual dispatch origin, final shipping costs and import arrangements are not confirmed.",
        "Final VAT and other applicable customer charges require separate verification.",
        "CJ Stripe payments and supplier orders remain disabled."
      ]
    };

  } finally {
    if (lockClient) {
      if (advisoryLockHeld) {
        try {
          // Advisory locks are session-scoped. Release explicitly
          // before returning the connection to the PostgreSQL pool.
          const result = await lockClient.query(
            "SELECT pg_advisory_unlock($1) AS unlocked",
            [SYNCHRONISATION_LOCK_KEY]
          );

          if (result?.rows?.[0]?.unlocked !== true) {
            destroyConnection = true;
          }
        } catch (error) {
          destroyConnection = true;
          console.error(
            "Unable to release CJ synchronisation lock:",
            error.message
          );
        }
      }

      lockClient.release(destroyConnection);
    }
  }
}

module.exports = {
  validateCJCheckout,
  CheckoutValidationError
};
