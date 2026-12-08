
"use strict";

// Public read-only CJ catalogue and provisional freight quotations.
// Uses a dedicated PostgreSQL SELECT-only account for yearbe_live.
// It NEVER starts Stripe payments, reserves inventory, or creates CJ orders.

const express = require("express");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");
const { getProductQuote } = require("../services/cjPricing");

const router = express.Router();
const DATABASE = "yearbe_live";
const READER = "yearbe_cj_reader";
const dbHost = process.env.CJ_PUBLIC_DB_HOST || "localhost";

const configured =
  process.env.CJ_PUBLIC_DB_NAME === DATABASE &&
  process.env.CJ_PUBLIC_DB_USER === READER &&
  Boolean(process.env.CJ_PUBLIC_DB_PASSWORD) &&
  ["localhost", "127.0.0.1", "::1"].includes(dbHost);

// No remote database or administrative PostgreSQL credentials are accepted.
const cataloguePool = configured
  ? new Pool({
      host: dbHost,
      port: Number(process.env.CJ_PUBLIC_DB_PORT || 5432),
      database: DATABASE,
      user: READER,
      password: process.env.CJ_PUBLIC_DB_PASSWORD,
      ssl: false,
      max: 4,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      options: "-c default_transaction_read_only=on"
    })
  : null;

router.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 180,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

router.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Cache-Control", "no-store");

  if (
    (process.env.NODE_ENV === "production" &&
      process.env.YEARBE_CJ_PUBLIC_CATALOGUE !== "1") ||
    !cataloguePool
  ) {
    return res.status(503).json({
      success: false,
      error: "The wider catalogue is not available yet."
    });
  }

  next();
});

function failure(res, error) {
  console.error("CJ public catalogue request failed:", error.message);
  return res.status(503).json({
    success: false,
    error: "The catalogue is temporarily unavailable."
  });
}

// These are browsing candidates, NOT proof of supply or saleability.
// Factory inventory is intentionally permitted for browse-only display.
const eligibleVariant = `
  v.product_id = p.id
  AND v.variant_availability_state = 'found'
  AND v.variant_availability_checked_at IS NOT NULL
  AND v.stock_checked_at IS NOT NULL
  AND v.reported_stock_quantity > 0
`;

const eligibleProduct = `
  p.status = 'draft'
  AND p.availability_state = 'found'
  AND p.availability_checked_at IS NOT NULL
  AND p.variants_synced_at IS NOT NULL
  AND p.inventory_synced_at IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM cj_variants v
    WHERE ${eligibleVariant}
  )
`;

router.get("/categories", async (req, res) => {
  try {
    const result = await cataloguePool.query(`
      SELECT
        COALESCE(c.group_name, 'Uncategorised') AS name,
        COUNT(*)::integer AS product_count
      FROM cj_products p
      LEFT JOIN cj_categories c ON c.category_id = p.category_id
      WHERE ${eligibleProduct}
      GROUP BY 1
      ORDER BY 1
    `);

    return res.json({
      success: true,
      browseOnly: true,
      paymentAllowed: false,
      categories: result.rows
    });
  } catch (error) {
    return failure(res, error);
  }
});

router.get("/products", async (req, res) => {
  const page = Number(req.query.page || 1);
  const limit = Number(req.query.limit || 20);
  const search = String(req.query.search || "").trim();
  const category = String(req.query.category || "").trim();

  if (
    !Number.isSafeInteger(page) || page < 1 || page > 10000 ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > 40 ||
    search.length > 100 || category.length > 200
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid catalogue filters."
    });
  }

  const filters = `
    FROM cj_products p
    LEFT JOIN cj_categories c ON c.category_id = p.category_id
    WHERE ${eligibleProduct}
      AND (
        $1 = '' OR
        STRPOS(
          LOWER(CONCAT_WS(' ', p.name, c.category_name, c.group_name)),
          LOWER($1)
        ) > 0
      )
      AND (
        $2 = '' OR
        COALESCE(c.group_name, 'Uncategorised') = $2
      )
  `;

  try {
    const params = [search, category];
    const count = await cataloguePool.query(
      `SELECT COUNT(*)::integer AS total ${filters}`,
      params
    );

    const result = await cataloguePool.query(`
      SELECT
        p.id,
        p.name,
        CASE
          WHEN p.image_url ~* '^https://' THEN p.image_url
          ELSE NULL
        END AS image_url,
        COALESCE(c.category_name, 'Uncategorised') AS category_name,
        (
          SELECT COUNT(*)::integer
          FROM cj_variants v
          WHERE ${eligibleVariant}
        ) AS variant_count
      ${filters}
      ORDER BY p.id
      LIMIT $3 OFFSET $4
    `, [...params, limit, (page - 1) * limit]);

    const total = count.rows[0].total;
    return res.json({
      success: true,
      browseOnly: true,
      paymentAllowed: false,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      products: result.rows
    });
  } catch (error) {
    return failure(res, error);
  }
});

router.get("/products/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) {
    return res.status(400).json({
      success: false,
      error: "Invalid product ID."
    });
  }

  try {
    const found = await cataloguePool.query(`
      SELECT
        p.id,
        p.name,
        CASE
          WHEN p.image_url ~* '^https://' THEN p.image_url
          ELSE NULL
        END AS image_url,
        COALESCE(c.category_name, 'Uncategorised') AS category_name
      FROM cj_products p
      LEFT JOIN cj_categories c ON c.category_id = p.category_id
      WHERE p.id = $1 AND ${eligibleProduct}
    `, [id]);

    if (found.rowCount === 0) {
      return res.status(404).json({
        success: false,
        error: "Product not found or not yet ready for browsing."
      });
    }

    const variants = await cataloguePool.query(`
      SELECT
        v.id,
        v.variant_key,
        CASE
          WHEN v.variant_image_url ~* '^https://'
            THEN v.variant_image_url
          ELSE NULL
        END AS variant_image_url
      FROM cj_variants v
      WHERE v.product_id = $1
        AND v.variant_availability_state = 'found'
        AND v.variant_availability_checked_at IS NOT NULL
        AND v.stock_checked_at IS NOT NULL
        AND v.reported_stock_quantity > 0
      ORDER BY v.id
      LIMIT 100
    `, [id]);

    return res.json({
      success: true,
      browseOnly: true,
      paymentAllowed: false,
      product: found.rows[0],
      variants: variants.rows
    });
  } catch (error) {
    return failure(res, error);
  }
});

// Freight quotations consume CJ API points. Limit public requests more
// strictly than product browsing, plus a short global cooldown and cache.
const quoteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({
    success: false,
    error: "Quotation limit reached. Please try again later."
  })
});

const QUOTE_CACHE_MS = 90 * 1000;
const quoteCache = new Map();
let quoteInProgress = false;
let nextQuoteAt = 0;

router.post("/quote", quoteLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store");

  // Production requires a separate explicit opt-in for public CJ API usage.
  if (
    (process.env.NODE_ENV === "production" &&
      process.env.YEARBE_CJ_PUBLIC_QUOTES !== "1") ||
    !process.env.CJ_API_KEY
  ) {
    return res.status(503).json({
      success: false,
      error: "Delivery quotations are not available yet."
    });
  }

  const {
    variantId,
    quantity = 1,
    destination = "GB",
    postcode = ""
  } = req.body || {};

  if (
    !Number.isSafeInteger(variantId) || variantId < 1 || variantId > 2147483647 ||
    !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20 ||
    typeof destination !== "string" || !/^[A-Z]{2}$/.test(destination) ||
    typeof postcode !== "string" || postcode.length > 20 ||
    (postcode.trim() !== "" && !/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(postcode.trim()))
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid product, quantity, country or postcode."
    });
  }

  try {
    // The browser supplies ONLY the local variant ID. SKU and supplier
    // identity are loaded from the read-only live catalogue.
    const found = await cataloguePool.query(`
      SELECT v.sku
      FROM cj_variants v
      JOIN cj_products p ON p.id = v.product_id
      WHERE v.id = $1
        AND ${eligibleProduct}
        AND ${eligibleVariant}
        AND p.availability_checked_at >= NOW() - INTERVAL '24 hours'
        AND p.variants_synced_at >= NOW() - INTERVAL '24 hours'
        AND p.inventory_synced_at >= NOW() - INTERVAL '24 hours'
        AND v.variant_availability_checked_at >= NOW() - INTERVAL '24 hours'
        AND v.stock_checked_at >= NOW() - INTERVAL '24 hours'
        AND v.sku IS NOT NULL
        AND LENGTH(TRIM(v.sku)) > 0
      LIMIT 1
    `, [variantId]);

    if (found.rowCount !== 1) {
      return res.status(409).json({
        success: false,
        error: "This option needs an availability refresh before quoting."
      });
    }

    const key = JSON.stringify([
      variantId, quantity, destination, postcode.trim().toUpperCase()
    ]);
    const cached = quoteCache.get(key);

    if (cached && cached.expiresAt > Date.now()) {
      return res.json(cached.response);
    }

    if (quoteInProgress || Date.now() < nextQuoteAt) {
      res.set("Retry-After", "6");
      return res.status(429).json({
        success: false,
        error: "A delivery quote was just requested. Please try again shortly."
      });
    }

    quoteInProgress = true;
    nextQuoteAt = Date.now() + 6000;

    try {
      const quote = await getProductQuote({
        sku: found.rows[0].sku,
        variantId,
        quantity,
        destination,
        postcode: postcode.trim(),
        origin: "CN", // First release quotes from China only.
        preferredMethod: "",
        dbPool: cataloguePool
      });

      if (
        quote.previewOnly !== true ||
        quote.readOnly !== true ||
        quote.quoteStatus !== "provisional" ||
        quote.readyForPayment !== false ||
        quote.paymentAllowed !== false ||
        quote.finalRetailTaxVerified !== false ||
        quote.shippingAndImportFeesVerified !== false ||
        quote.finalCustomerPayablePence !== null ||
        quote.stripePaymentIntentCreated !== false ||
        quote.supplierOrderCreated !== false ||
        !/^(0|[1-9]\d*)\.\d{2}$/.test(quote.sellingPriceGBP) ||
        Number(quote.sellingPriceGBP) <= 0 ||
        typeof quote.shippingMethod !== "string" ||
        !quote.shippingMethod.trim()
      ) {
        throw new Error("Invalid provisional quotation response");
      }

      // Public response: NO supplier cost, profit, margin, warehouse
      // quantities, underlying CJ variant ID, or internal evidence.
      const response = {
        success: true,
        previewOnly: true,
        quoteStatus: "provisional",
        paymentAllowed: false,
        readyForPayment: false,
        finalCustomerPayablePence: null,
        currency: "GBP",
        quantity,
        destination,
        postcode: postcode.trim().toUpperCase(),
        estimatedTotalGBP: quote.sellingPriceGBP,
        shippingMethod: quote.shippingMethod,
        transitTime: quote.transitTime,
        requiresProcurement: quote.requiresProcurement === true,
        origin: "CN",
        checkedAt: new Date().toISOString(),
        message: "Provisional product and freight estimate. CJ says CJPacket Ordinary is generally DDP to Great Britain, but route coverage and Yearbe retail VAT remain unconfirmed. Payment is unavailable."
      };

      if (quoteCache.size >= 100) {
        quoteCache.delete(quoteCache.keys().next().value);
      }
      quoteCache.set(key, {
        response,
        expiresAt: Date.now() + QUOTE_CACHE_MS
      });

      return res.json(response);
    } finally {
      quoteInProgress = false;
    }
  } catch (error) {
    console.error("Public CJ quotation error:", error.message);
    return res.status(503).json({
      success: false,
      error: "No valid delivery quotation is available for this option and destination. Check supplier costs and inventory freshness, then try again."
    });
  }
});


 // Requote every line from the trusted database. These separate freight
 // estimates are NOT a combined CJ consignment quotation or a payable total.
 const basketLimiter = rateLimit({
   windowMs: 15 * 60 * 1000,
   limit: 6,
   standardHeaders: "draft-7",
   legacyHeaders: false
 });
 let basketBusy = false;
 let basketNextAt = 0;

 router.post("/basket/estimate", basketLimiter, async (req, res) => {
   res.set("Cache-Control", "no-store");
   if (
     (process.env.NODE_ENV === "production" &&
       process.env.YEARBE_CJ_PUBLIC_QUOTES !== "1") ||
     !process.env.CJ_API_KEY
   ) {
     return res.status(503).json({
       success: false, error: "Basket estimates are not available yet."
     });
   }

   const { items, destination, postcode = "" } = req.body || {};
   if (
     !Array.isArray(items) || items.length < 1 || items.length > 5 ||
     typeof destination !== "string" || !/^[A-Z]{2}$/.test(destination) ||
     typeof postcode !== "string" || postcode.length > 20 ||
     (destination === "GB" && !postcode.trim()) ||
     (postcode.trim() && !/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(postcode.trim())) ||
     items.some(item =>
       !item || typeof item !== "object" || Array.isArray(item) ||
       Object.keys(item).some(k => !["variantId", "quantity", "shippingMethod"].includes(k)) ||
       !Number.isSafeInteger(item.variantId) || item.variantId < 1 ||
       item.variantId > 2147483647 ||
       !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 20 ||
       typeof item.shippingMethod !== "string" ||
       !item.shippingMethod.trim() || item.shippingMethod.length > 100
     ) ||
     new Set(items.map(item => item.variantId)).size !== items.length
   ) {
     return res.status(400).json({
       success: false, error: "Invalid basket, destination or delivery postcode."
     });
   }
   if (basketBusy || quoteInProgress || Date.now() < basketNextAt) {
     res.set("Retry-After", "10");
     return res.status(429).json({
       success: false, error: "A quote is already running. Please try again shortly."
     });
   }

   basketBusy = true;
   basketNextAt = Date.now() + 10000;
   try {
     const ids = items.map(item => item.variantId);
     const records = await cataloguePool.query(`
       SELECT v.id, v.sku
       FROM cj_variants v
       JOIN cj_products p ON p.id = v.product_id
       WHERE v.id = ANY($1::integer[])
         AND ${eligibleProduct}
         AND ${eligibleVariant}
         AND p.availability_checked_at >= NOW() - INTERVAL '24 hours'
         AND p.variants_synced_at >= NOW() - INTERVAL '24 hours'
         AND p.inventory_synced_at >= NOW() - INTERVAL '24 hours'
         AND v.variant_availability_checked_at >= NOW() - INTERVAL '24 hours'
         AND v.stock_checked_at >= NOW() - INTERVAL '24 hours'
         AND LENGTH(TRIM(v.sku)) > 0
     `, [ids]);
     const byId = new Map(records.rows.map(record => [record.id, record.sku]));
     if (byId.size !== items.length) {
       return res.status(409).json({
         success: false,
         error: "Some items need an inventory refresh before a new estimate."
       });
     }

     const lines = [];
     let totalPence = 0;
     for (const item of items) {
       const quote = await getProductQuote({
         sku: byId.get(item.variantId),
         variantId: item.variantId,
         quantity: item.quantity,
         destination,
         postcode: postcode.trim().toUpperCase(),
         origin: "CN",
         preferredMethod: item.shippingMethod.trim(),
         dbPool: cataloguePool
       });
       if (
         quote.previewOnly !== true || quote.readOnly !== true ||
         quote.paymentAllowed !== false || quote.readyForPayment !== false ||
         quote.finalCustomerPayablePence !== null ||
         quote.quoteStatus !== "provisional" ||
         quote.quantity !== item.quantity || quote.destination !== destination ||
         quote.shippingMethod !== item.shippingMethod.trim() ||
         typeof quote.sellingPriceGBP !== "string" ||
         !/^(0|[1-9]\d*)\.\d{2}$/.test(quote.sellingPriceGBP)
       ) {
         throw new Error("A supplier estimate could not be verified.");
       }
       const pence = Number(quote.sellingPriceGBP.replace(".", ""));
       if (!Number.isSafeInteger(pence) || pence < 1) {
         throw new Error("Invalid estimated basket amount.");
       }
       totalPence += pence;
       if (!Number.isSafeInteger(totalPence) || totalPence > 100000000) {
         throw new Error("Basket estimate is too large.");
       }
       lines.push({
         variantId: item.variantId,
         quantity: item.quantity,
         shippingMethod: quote.shippingMethod,
         estimatedTotalGBP: quote.sellingPriceGBP,
         requiresProcurement: quote.requiresProcurement === true
       });
     }

     return res.json({
       success: true,
       previewOnly: true,
       paymentAllowed: false,
       readyForPayment: false,
       finalCustomerPayablePence: null,
       stripePaymentIntentCreated: false,
       supplierOrderCreated: false,
       currency: "GBP",
       destination,
       postcode: postcode.trim().toUpperCase(),
       lines,
       estimatedTotalGBP: (totalPence / 100).toFixed(2),
       combinedFreightVerified: false,
       finalRetailTaxVerified: false,
       checkedAt: new Date().toISOString(),
       message: "Sum of independently re-quoted product and freight estimates. Combined-parcel freight, retail VAT and final payable total are not verified."
     });
   } catch (error) {
     console.error("Public basket estimate failed:", error.message);
     return res.status(503).json({
       success: false,
       error: "Basket estimate unavailable. Refresh inventory or try again later."
     });
   } finally {
     basketBusy = false;
   }
 });


// Separate MULTI-ITEM freight trial. It does not replace existing basket estimates
// or the independent Stripe sandbox and cannot approve a customer checkout.
const { combinedBasketPreview } = require("../services/cjCombinedBasketPreview");
const combinedLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  standardHeaders: "draft-7",
  legacyHeaders: false
});
let combinedBusy = false;
let combinedNextAt = 0;
router.post("/basket/combined-freight-preview", combinedLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if ((process.env.NODE_ENV === "production" &&
       process.env.YEARBE_CJ_PUBLIC_QUOTES !== "1") || !process.env.CJ_API_KEY) {
    return res.status(503).json({
      success: false, error: "Combined CJ freight trial is unavailable."
    });
  }
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(k => !["items", "destination", "postcode"].includes(k))) {
    return res.status(400).json({ success: false, error: "Invalid combined basket request." });
  }
  if (combinedBusy || basketBusy || quoteInProgress ||
      Date.now() < combinedNextAt || Date.now() < nextQuoteAt) {
    res.set("Retry-After", "10");
    return res.status(429).json({ success: false,
      error: "A CJ quotation is already running. Please try shortly." });
  }
  combinedBusy = true;
  combinedNextAt = Date.now() + 10000;
  try {
    const quote = await combinedBasketPreview({
      items: body.items,
      destination: body.destination,
      postcode: body.postcode,
      dbPool: cataloguePool
    });
    return res.json(quote);
  } catch (error) {
    console.error("CJ combined freight preview:", error.message);
    const invalid = /Combined freight trial requires/.test(error.message);
    const stale = /failed combined quote safety checks|variant is unavailable/.test(error.message);
    const currency = /exchange rates/.test(error.message);
    const freight = /freight response|freight trial|shipping method|combined estimate/.test(error.message);
    return res.status(invalid ? 400 : stale ? 409 : 503).json({
      success: false,
      error: invalid
        ? "Combined basket requires 2-5 distinct variants using one shipping method."
        : stale
          ? "At least one basket option needs a current product, price or inventory refresh."
          : currency
            ? "Basket supplier exchange rates are inconsistent; refresh catalogue costs."
            : freight
              ? "CJ did not return an eligible combined delivery quote for these products and shipping method."
              : "Combined CJ quotation unavailable. See the backend CJ combined freight preview log."
    });
  } finally {
    combinedBusy = false;
  }
});


// Read-only order launch inspection. Never creates a customer order or payment.
// In particular, supplier stock and freight alone never unlock checkout.
const { inspectOrderReadiness } = require("../services/cjOrderReadiness");
const orderReadinessLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: "draft-7",
  legacyHeaders: false
});
router.post("/basket/order-readiness", orderReadinessLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (process.env.NODE_ENV === "production" ||
      process.env.YEARBE_CATALOGUE_PREVIEW !== "1") {
    return res.status(503).json({
      success: false, orderPlacementEnabled: false,
      error: "Order readiness reports are only available in local preview."
    });
  }
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key =>
        !["items", "destination", "postcode"].includes(key))) {
    return res.status(400).json({ success: false,
      error: "Invalid order readiness request." });
  }
  try {
    const report = await inspectOrderReadiness({
      items: body.items,
      destination: body.destination,
      postcode: body.postcode,
      dbPool: cataloguePool
    });
    return res.json(report);
  } catch (error) {
    const invalid = /Order readiness currently supports/.test(error.message);
    console.error("CJ order readiness:", error.message);
    return res.status(invalid ? 400 : 503).json({
      success: false, orderPlacementEnabled: false,
      error: invalid
        ? "Readiness checks currently support a Great Britain postcode and 1-5 products."
        : "Order readiness cannot be checked at present."
    });
  }
});

module.exports = router;
