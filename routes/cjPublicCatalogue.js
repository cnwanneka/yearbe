
"use strict";

const express = require("express");
const rateLimit = require("express-rate-limit");
const pool = require("../database/db");

const router = express.Router();

// Public read-only browsing. The existing /api/cj development API
// remains separate and must never be mounted publicly.
router.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 180,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

router.use((req, res, next) => {
  res.set("Cache-Control", "public, max-age=60");
  res.set("X-Content-Type-Options", "nosniff");

  // Require deliberate approval before opening public CJ previews
  // on a production deployment.
  if (
    process.env.NODE_ENV === "production" &&
    process.env.YEARBE_CJ_PUBLIC_CATALOGUE !== "1"
  ) {
    res.set("Cache-Control", "no-store");
    return res.status(503).json({
      success: false,
      error: "Our wider catalogue is coming soon."
    });
  }

  next();
});

function failure(res, error) {
  console.error("Public CJ catalogue:", error.message);
  res.set("Cache-Control", "no-store");
  return res.status(503).json({
    success: false,
    error: "The catalogue is temporarily unavailable."
  });
}

router.get("/categories", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COALESCE(c.group_name, 'Uncategorised') AS name,
        COUNT(*)::integer AS product_count
      FROM cj_products p
      LEFT JOIN cj_categories c ON c.category_id = p.category_id
      WHERE p.status = 'draft'
      GROUP BY 1
      ORDER BY 1
    `);

    return res.json({
      success: true,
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
    WHERE p.status = 'draft'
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
    const count = await pool.query(
      `SELECT COUNT(*)::integer AS total ${filters}`,
      params
    );

    const result = await pool.query(`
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
          WHERE v.product_id = p.id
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
    const found = await pool.query(`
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
      WHERE p.id = $1 AND p.status = 'draft'
    `, [id]);

    if (found.rowCount === 0) {
      return res.status(404).json({
        success: false,
        error: "Product not found."
      });
    }

    // Never expose supplier costs, warehouse quantities, CJ IDs,
    // checkout tokens, import evidence or Stripe information.
    const variants = await pool.query(`
      SELECT
        id,
        variant_key,
        CASE
          WHEN variant_image_url ~* '^https://' THEN variant_image_url
          ELSE NULL
        END AS variant_image_url
      FROM cj_variants
      WHERE product_id = $1
      ORDER BY id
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
