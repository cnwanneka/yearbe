
"use strict";

const express = require("express");
const pool = require("../database/db");

const router = express.Router();

const {
  checkCJPaymentReadinessWithWarehouse,
  prepareCJStripePaymentWithWarehouse
} = require("../services/cjWarehousePaymentGuard");

const {
  checkCJWarehouseEligibility
} = require("../services/cjWarehouseEligibility");

const { checkCJUKRetailTax } = require("../services/cjUKRetailTax");

const {
  checkCJImportShippingAssessment
} = require("../services/cjImportShippingAssessment");

const {
  listCJImportEvidence,
  addCJImportEvidence
} = require("../services/cjImportEvidence");

const { getProductQuote } = require("../services/cjPricing");

const {
  validateCJCheckout,
  CheckoutValidationError
} = require("../services/validateCJCheckout");

const {
  createCJCheckoutSession,
  getCJCheckoutSession,
  revalidateCJCheckoutSession,
  cancelCJCheckoutSession,
  CheckoutSessionError
} = require("../services/cjCheckoutSessions");

const {
  convertGBP,
  SUPPORTED_CURRENCIES
} = require("../services/currencyService");

const {
  createCJPaymentLockTest,
  discardCJPaymentLockTest
} = require("../services/cjPaymentLockTest");

// The entire CJ catalogue and checkout preview remains local-only.
// Do not make this route public until production auth, rate limiting,
// checkout verification, tax and payment controls have been audited.
router.use((req, res, next) => {
  const localAddresses = [
    "127.0.0.1",
    "::1",
    "::ffff:127.0.0.1"
  ];

  if (!localAddresses.includes(req.socket.remoteAddress)) {
    return res.status(403).json({
      error: "Local preview only"
    });
  }

  next();
});

router.get("/categories", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COALESCE(c.group_name, 'Uncategorised') AS name,
        COUNT(*)::integer AS product_count
      FROM cj_products p
      LEFT JOIN cj_categories c
        ON c.category_id = p.category_id
      WHERE p.status = 'draft'
      GROUP BY 1
      ORDER BY 1
    `);

    return res.json({
      success: true,
      categories: result.rows
    });

  } catch (error) {
    console.error("Category error:", error.message);

    return res.status(500).json({
      error: "Unable to retrieve categories"
    });
  }
});

router.get("/products", async (req, res) => {
  try {
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 20);

    const search = String(req.query.search || "").trim();
    const category = String(req.query.category || "").trim();

    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 1000000 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      search.length > 100 ||
      category.length > 200
    ) {
      return res.status(400).json({
        error: "Invalid search parameters"
      });
    }

    const offset = (page - 1) * limit;

    const filters = `
      FROM cj_products p
      LEFT JOIN cj_categories c
        ON c.category_id = p.category_id
      WHERE p.status = 'draft'
        AND (
          $1 = '' OR
          STRPOS(
            LOWER(
              CONCAT_WS(
                ' ',
                p.name,
                c.category_name,
                c.group_name
              )
            ),
            LOWER($1)
          ) > 0
        )
        AND (
          $2 = '' OR
          COALESCE(c.group_name, 'Uncategorised') = $2
        )
    `;

    const countResult = await pool.query(
      `SELECT COUNT(*) AS total ${filters}`,
      [search, category]
    );

    const total = Number(countResult.rows[0].total);

    const result = await pool.query(`
      SELECT
        p.id,
        p.name,
        p.image_url,
        p.category_id,
        p.status,
        COALESCE(
          c.category_name,
          'Uncategorised'
        ) AS category_name,
        (
          SELECT COUNT(*)::integer
          FROM cj_variants v
          WHERE v.product_id = p.id
        ) AS variant_count
      ${filters}
      ORDER BY p.id
      LIMIT $3 OFFSET $4
    `, [search, category, limit, offset]);

    return res.json({
      success: true,
      previewOnly: true,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      products: result.rows
    });

  } catch (error) {
    console.error("Catalogue error:", error.message);

    return res.status(500).json({
      error: "Unable to retrieve catalogue"
    });
  }
});

router.get("/products/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (
      !Number.isInteger(id) ||
      id < 1 ||
      id > 2147483647
    ) {
      return res.status(400).json({
        error: "Invalid product ID"
      });
    }

    const productResult = await pool.query(`
      SELECT id, name, image_url, category_id
      FROM cj_products
      WHERE id = $1 AND status = 'draft'
    `, [id]);

    if (productResult.rows.length === 0) {
      return res.status(404).json({
        error: "Product not found"
      });
    }

    const variantResult = await pool.query(`
      SELECT
        id,
        sku,
        variant_key,
        variant_image_url
      FROM cj_variants
      WHERE product_id = $1
      ORDER BY id
    `, [id]);

    return res.json({
      success: true,
      previewOnly: true,
      product: productResult.rows[0],
      variants: variantResult.rows
    });

  } catch (error) {
    console.error("Product details error:", error.message);

    return res.status(500).json({
      error: "Unable to retrieve product details"
    });
  }
});

// A provisional quote must never be promoted into a checkout approval.
// Reject an unexpected or older pricing-service response instead of
// assuming a supplier freight estimate is the final payable amount.
function requireProvisionalQuote(quote) {
  if (
    !quote ||
    quote.previewOnly !== true ||
    quote.readOnly !== true ||
    quote.quoteStatus !== "provisional" ||
    quote.readyForPayment !== false ||
    quote.paymentAllowed !== false ||
    quote.stripePaymentIntentCreated !== false ||
    quote.supplierOrderCreated !== false ||
    quote.finalRetailTaxVerified !== false ||
    quote.shippingAndImportFeesVerified !== false ||
    quote.finalCustomerPayablePence !== null ||
    ![
      "warehouse_candidate",
      "factory_procurement_preview"
    ].includes(quote.fulfilmentMode) ||
    typeof quote.sellingPriceGBP !== "string" ||
    !/^(0|[1-9]\d*)\.\d{2}$/.test(quote.sellingPriceGBP) ||
    Number(quote.sellingPriceGBP) <= 0 ||
    quote.currency !== "GBP" ||
    typeof quote.shippingMethod !== "string" ||
    !quote.shippingMethod.trim()
  ) {
    throw new Error("Provisional CJ quote unavailable");
  }
}

// Shared local-development limiter for requests that may call CJ.
let quoteInProgress = false;
let nextQuoteAt = 0;

router.post("/quote", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const {
    variantId,
    quantity = 1,
    destination = "GB",
    currency = "GBP",
    origin = "CN",
    preferredMethod = "",
    postcode = ""
  } = req.body || {};

  if (
    !Number.isInteger(variantId) ||
    variantId < 1 ||
    variantId > 2147483647 ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 20 ||
    typeof destination !== "string" ||
    !/^[A-Z]{2}$/.test(destination) ||
    typeof origin !== "string" ||
    !/^[A-Z]{2}$/.test(origin) ||
    typeof currency !== "string" ||
    !SUPPORTED_CURRENCIES.includes(currency) ||
    typeof preferredMethod !== "string" ||
    preferredMethod.length > 100 ||
    typeof postcode !== "string" ||
    postcode.length > 30
  ) {
    return res.status(400).json({
      error: "Invalid quotation request"
    });
  }

  if (quoteInProgress || Date.now() < nextQuoteAt) {
    return res.status(429).json({
      error: "Please wait a few seconds and try again"
    });
  }

  quoteInProgress = true;

  try {
    // SKU comes from the database, not the browser.
    const result = await pool.query(`
      SELECT v.sku
      FROM cj_variants v
      JOIN cj_products p ON p.id = v.product_id
      WHERE v.id = $1
        AND p.status = 'draft'
    `, [variantId]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "Product variant not found"
      });
    }

    const quote = await getProductQuote({
      sku: result.rows[0].sku,
      variantId,
      destination,
      origin,
      quantity,
      preferredMethod,
      postcode
    });

    requireProvisionalQuote(quote);

    const converted = await convertGBP(
      quote.sellingPriceGBP,
      currency
    );

    if (
      !converted ||
      typeof converted.formattedPrice !== "string"
    ) {
      throw new Error("Currency conversion unavailable");
    }

    // Keep the fields used by the existing product page and basket.
    // Additional fields describe supplier evidence, NOT payment approval.
    return res.json({
      success: true,
      previewOnly: true,
      readOnly: true,

      quantity,
      destination,
      currency,

      priceGBP: quote.sellingPriceGBP,
      displayPrice: converted.formattedPrice,
      shippingMethod: quote.shippingMethod,
      transitTime: quote.transitTime,

      fulfilmentMode: quote.fulfilmentMode,
      requiresProcurement: quote.requiresProcurement === true,

      warehouseStockCandidate:
        quote.warehouseStockCandidate === true,

      factoryStockCandidate:
        quote.factoryStockCandidate === true,

      quoteStatus: "provisional",

      shippingQuoteType:
        quote.shippingQuoteType || "CJ trial estimate",

      supplierAvailabilityConfirmed: false,
      dispatchOriginConfirmed: false,
      shippingAndImportFeesVerified: false,
      finalRetailTaxVerified: false,
      finalCustomerPayablePence: null,

      readyForPayment: false,
      paymentAllowed: false,
      stripePaymentIntentCreated: false,
      supplierOrderCreated: false,

      blockers: [
        "The displayed price is provisional, including estimated delivery but excluding unverified applicable retail taxes.",

        quote.fulfilmentMode === "factory_procurement_preview"
          ? "Factory stock requires CJ procurement; supplier availability and dispatch are not guaranteed."
          : "Reported warehouse inventory does not confirm allocation or dispatch origin.",

        "Final VAT, customs responsibilities and customer-payable amount need separate server-side verification."
      ]
    });

  } catch (error) {
    console.error("Quote error:", error.message);

    const safeErrors = [
      "Inventory needs refreshing",
      "GBP costs need refreshing",
      "Insufficient reported stock",
      "No qualifying warehouse or factory stock reported for this origin",
      "No shipping options available",
      "Requested shipping method unavailable"
    ];

    return res.status(422).json({
      error: safeErrors.includes(error.message)
        ? error.message
        : "Unable to calculate delivery price"
    });

  } finally {
    quoteInProgress = false;
    nextQuoteAt = Date.now() + 1500;
  }
});

// Secure CJ checkout validation — still preview-only.
// The validation service must independently rebuild basket contents;
// it must not trust price or availability flags stored in a browser cart.
router.post("/validate-checkout", async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (quoteInProgress || Date.now() < nextQuoteAt) {
    return res.status(429).json({
      success: false,
      error: "Please wait a few seconds and try again"
    });
  }

  quoteInProgress = true;

  try {
    const result = await validateCJCheckout(
      req.body || {}
    );

    return res.json(result);

  } catch (error) {
    console.error(
      "Checkout validation error:",
      error.message
    );

    if (error instanceof CheckoutValidationError) {
      return res.status(error.status).json({
        success: false,
        validated: false,
        previewOnly: true,
        paymentAllowed: false,
        error: error.message
      });
    }

    return res.status(500).json({
      success: false,
      validated: false,
      previewOnly: true,
      paymentAllowed: false,
      error: "Unable to validate basket. Please try again."
    });

  } finally {
    quoteInProgress = false;
    nextQuoteAt = Date.now() + 1500;
  }
});

// Shared handler for authenticated CJ preview checkout sessions.
async function handleCJSessionRequest(
  req,
  res,
  operation,
  requiresLiveValidation = false,
  successStatus = 200
) {
  res.set("Cache-Control", "no-store");

  if (requiresLiveValidation) {
    if (quoteInProgress || Date.now() < nextQuoteAt) {
      return res.status(429).json({
        success: false,
        previewOnly: true,
        paymentAllowed: false,
        error: "Please wait a few seconds and try again"
      });
    }

    quoteInProgress = true;
  }

  try {
    const result = await operation(req.body || {});

    return res.status(successStatus).json(result);

  } catch (error) {
    console.error(
      "CJ checkout session error:",
      error.message
    );

    if (
      error instanceof CheckoutSessionError ||
      error instanceof CheckoutValidationError
    ) {
      return res.status(error.status).json({
        success: false,
        validated: false,
        previewOnly: true,
        paymentAllowed: false,
        error: error.message
      });
    }

    return res.status(500).json({
      success: false,
      validated: false,
      previewOnly: true,
      paymentAllowed: false,
      error: "Unable to process checkout session"
    });

  } finally {
    if (requiresLiveValidation) {
      quoteInProgress = false;
      nextQuoteAt = Date.now() + 1500;
    }
  }
}

// Create a secure CJ preview checkout session.
router.post("/checkout/create", (req, res) =>
  handleCJSessionRequest(
    req, res, createCJCheckoutSession, true, 201
  )
);

// Retrieve checkout session.
router.post("/checkout/status", (req, res) =>
  handleCJSessionRequest(
    req, res, getCJCheckoutSession
  )
);

// Revalidate checkout session.
router.post("/checkout/revalidate", (req, res) =>
  handleCJSessionRequest(
    req, res, revalidateCJCheckoutSession, true
  )
);

// Cancel checkout session.
router.post("/checkout/cancel", (req, res) =>
  handleCJSessionRequest(
    req, res, cancelCJCheckoutSession
  )
);

// Read-only payment preflight with live warehouse checks.
router.post("/checkout/payment-preflight", (req, res) =>
  handleCJSessionRequest(
    req, res, checkCJPaymentReadinessWithWarehouse, true
  )
);

// Database-only payment locking tests.
router.post("/checkout/payment-lock-test/create", (req, res) =>
  handleCJSessionRequest(
    req, res, createCJPaymentLockTest
  )
);

router.post("/checkout/payment-lock-test/discard", (req, res) =>
  handleCJSessionRequest(
    req, res, discardCJPaymentLockTest
  )
);

// Stripe payment preparation remains development-only.
// It must not create a real payment.
router.post("/checkout/payment-attempt/prepare", (req, res) =>
  handleCJSessionRequest(
    req, res, prepareCJStripePaymentWithWarehouse, true
  )
);

// Read-only live warehouse inventory inspection.
router.post("/checkout/warehouse-stock", (req, res) =>
  handleCJSessionRequest(
    req, res, checkCJWarehouseEligibility, true
  )
);

// Authenticated UK retail-tax review.
router.post("/checkout/uk-retail-tax", (req, res) =>
  handleCJSessionRequest(
    req, res, checkCJUKRetailTax
  )
);

// Authenticated import and shipping review.
router.post("/checkout/uk-import-shipping", (req, res) =>
  handleCJSessionRequest(
    req, res, checkCJImportShippingAssessment
  )
);

// Manual evidence ledger; these operations do not create payments.
router.post("/checkout/import-evidence/list", (req, res) =>
  handleCJSessionRequest(
    req, res, listCJImportEvidence
  )
);

router.post("/checkout/import-evidence/add", (req, res) =>
  handleCJSessionRequest(
    req, res, addCJImportEvidence
  )
);

router.use(
  "/product-evidence",
  require("./cjProductEvidenceRoutes")
);

// Sandbox only. This router is already protected by the local-preview IP gate.
router.use("/stripe-sandbox", require("./cjStripeSandbox"));

module.exports = router;

