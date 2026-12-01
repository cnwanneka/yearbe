
"use strict";

// Public, browse-only CJ catalogue.
// Uses a dedicated PostgreSQL SELECT-only account for yearbe_live.
// The normal development/payment database connection is unchanged.

const express = require("express");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");

const router = express.Router();
const DATABASE = "yearbe_live";
const READER = "yearbe_cj_reader";

const dbHost = process.env.CJ_PUBLIC_DB_HOST || "localhost";
const isLocalHost = ["localhost", "127.0.0.1", "::1"]
  .includes(dbHost);

const configured =
  process.env.CJ_PUBLIC_DB_NAME === DATABASE &&
  process.env.CJ_PUBLIC_DB_USER === READER &&
  Boolean(process.env.CJ_PUBLIC_DB_PASSWORD) &&
  isLocalHost;

// Do not open public catalogue access without its dedicated
// read-only credentials.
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
  res.set("Cache-Control", "public, max-age=60");

  if (
    (process.env.NODE_ENV === "production" &&
      process.env.YEARBE_CJ_PUBLIC_CATALOGUE !== "1") ||
    !cataloguePool
  ) {
    res.set("Cache-Control", "no-store");
    return res.status(503).json({
      success: false,
      error: "The wider catalogue is not available yet."
    });
  }

  next();
});

function failure(res, error) {
  console.error("CJ public catalogue read failed:", error.message);

  res.set("Cache-Control", "no-store");

  return res.status(503).json({
    success: false,
    error: "The catalogue is temporarily unavailable."
  });
}

// These requirements are shared by the catalogue, category list,
// and individual product pages.
//
// Reported stock may include CJ factory inventory. This is strictly
// a browsing filter and does NOT authorise payment or fulfilment.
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

// GET /api/public/cj/categories
router.get("/categories", async (req, res) => {
  try {
    const result = await cataloguePool.query(`
      SELECT
        COALESCE(c.group_name, 'Uncategorised') AS name,
        COUNT(*)::integer AS product_count
      FROM cj_products p
      LEFT JOIN cj_categories c
        ON c.category_id = p.category_id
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

// GET /api/public/cj/products
router.get("/products", async (req, res) => {
  const page = Number(req.query.page || 1);
  const limit = Number(req.query.limit || 20);
  const search = String(req.query.search || "").trim();
  const category = String(req.query.category || "").trim();

  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 10000 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 40 ||
    search.length > 100 ||
    category.length > 200
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid catalogue filters."
    });
  }

  const filters = `
    FROM cj_products p
    LEFT JOIN cj_categories c
      ON c.category_id = p.category_id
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
          WHEN p.image_url ~* '^https://'
            THEN p.image_url
          ELSE NULL
        END AS image_url,

        COALESCE(
          c.category_name,
          'Uncategorised'
        ) AS category_name,

        (
          SELECT COUNT(*)::integer
          FROM cj_variants v
          WHERE ${eligibleVariant}
        ) AS variant_count

      ${filters}

      ORDER BY p.id
      LIMIT $3 OFFSET $4
    `, [
      ...params,
      limit,
      (page - 1) * limit
    ]);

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

// GET /api/public/cj/products/:id
router.get("/products/:id", async (req, res) => {
  const id = Number(req.params.id);

  if (
    !Number.isSafeInteger(id) ||
    id < 1 ||
    id > 2147483647
  ) {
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
          WHEN p.image_url ~* '^https://'
            THEN p.image_url
          ELSE NULL
        END AS image_url,

        COALESCE(
          c.category_name,
          'Uncategorised'
        ) AS category_name

      FROM cj_products p
      LEFT JOIN cj_categories c
        ON c.category_id = p.category_id

      WHERE p.id = $1
        AND ${eligibleProduct}
    `, [id]);

    if (found.rowCount === 0) {
      return res.status(404).json({
        success: false,
        error: "Product not found or not yet ready for browsing."
      });
    }

    // Display-only options. No supplier costs, warehouse inventory,
    // CJ supplier IDs or payment metadata are returned.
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

module.exports = router;
