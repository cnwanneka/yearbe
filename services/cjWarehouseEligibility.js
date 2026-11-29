

"use strict";

const pool = require("../database/db");
const { cjRequest } = require("./cjApi");
const {
  getCheckoutAccess,
  CheckoutSessionError
} = require("./cjCheckoutSessions");

const MAX_VARIANTS = 10;

// A live inventory lookup is NOT proof of dispatch origin, a reserved unit,
// a valid shipping service, or a confirmed final customer price.
// Never populate verifiedOriginCheckoutEvidence from warehouse inventory alone.

function ensurePreviewMode() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.YEARBE_CATALOGUE_PREVIEW !== "1"
  ) {
    throw new CheckoutSessionError("CJ warehouse check is unavailable", 503);
  }
}

function assertCheckout(checkout, revision) {
  if (
    !checkout ||
    checkout.status !== "preview_validated" ||
    checkout.preview_only !== true ||
    checkout.payment_allowed !== false ||
    checkout.not_expired !== true ||
    checkout.revision !== revision
  ) {
    throw new CheckoutSessionError(
      "Checkout is expired or has changed. Revalidate it before checking stock.",
      409
    );
  }
}

function normaliseItems(request) {
  if (!request || !Array.isArray(request.items) || request.items.length === 0) {
    throw new CheckoutSessionError("Checkout items are unavailable", 409);
  }

  const totals = new Map();

  for (const item of request.items) {
    const variantId = item?.variantId;
    const quantity = item?.quantity;

    if (
      !Number.isSafeInteger(variantId) || variantId < 1 ||
      !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20
    ) {
      throw new CheckoutSessionError("Invalid stored checkout items", 409);
    }

    const nextQuantity = (totals.get(variantId) || 0) + quantity;

    if (nextQuantity > 20) {
      throw new CheckoutSessionError(
        "Stored item quantity exceeds checkout limit",
        409
      );
    }

    totals.set(variantId, nextQuantity);
  }

  if (totals.size > MAX_VARIANTS) {
    throw new CheckoutSessionError(
      `Warehouse check supports at most ${MAX_VARIANTS} distinct variants`,
      422
    );
  }

  return [...totals].map(([variantId, quantity]) => ({
    variantId,
    quantity
  }));
}

async function readLockedCheckout(client, checkoutId, tokenHash) {
  const result = await client.query(`
    SELECT checkout_id, revision, status, preview_only, payment_allowed,
           checkout_request, (expires_at > NOW()) AS not_expired
    FROM yearbe_cj_checkout_sessions
    WHERE checkout_id = $1 AND access_token_hash = $2
    FOR UPDATE
  `, [checkoutId, tokenHash]);

  if (result.rowCount !== 1) {
    throw new CheckoutSessionError("Checkout session not found", 404);
  }

  return result.rows[0];
}

async function inShortTransaction(callback) {
  const client = await pool.connect();
  let begun = false;

  try {
    await client.query("BEGIN");
    begun = true;

    await client.query("SET LOCAL lock_timeout = '5s'");

    const result = await callback(client);

    await client.query("COMMIT");
    begun = false;

    return result;
  } catch (error) {
    if (begun) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {
        // Connection failed.
      }
    }

    if (error.code === "55P03") {
      throw new CheckoutSessionError(
        "Checkout is busy. Please retry.",
        409
      );
    }

    throw error;
  } finally {
    client.release();
  }
}

function unwrapVariant(response) {
  // Support the CJ API envelope or an already-unwrapped response.
  if (!response || typeof response !== "object") {
    return null;
  }

  if (
    response.result === false ||
    (response.code != null && Number(response.code) !== 200)
  ) {
    return null;
  }

  if (response.data && typeof response.data === "object") {
    const nested = response.data;

    if (
      nested.result === false ||
      (nested.code != null && Number(nested.code) !== 200)
    ) {
      return null;
    }

    if (
      nested.data &&
      typeof nested.data === "object" &&
      nested.data.vid
    ) {
      return nested.data;
    }

    if (nested.vid) {
      return nested;
    }
  }

  return response.vid ? response : null;
}

function checkedCount(value) {
  return Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function normaliseCountryCode(value) {
  if (typeof value !== "string") {
    return null;
  }

  const code = value.trim().toUpperCase();

  return /^[A-Z]{2}$/.test(code) ? code : null;
}

function evaluateWarehouseRows(rows, quantity) {
  if (!Array.isArray(rows)) {
    return [];
  }

  return rows.map(row => {
    const countryCode = normaliseCountryCode(row?.countryCode);
    const cjStock = checkedCount(row?.cjInventory);
    const factoryStock = checkedCount(row?.factoryInventory);

    // CJ documents 1 as verified, 2 as unverified inventory.
    const verified =
      row?.verifiedWarehouse === 1 ||
      row?.verifiedWarehouse === "1";

    const subStocks = Array.isArray(row?.stock)
      ? row.stock
      : [];

    // If sub-warehouse quantities are provided, at least one
    // sub-warehouse must independently cover the requested quantity.
    const hasSubWarehouseStock =
      subStocks.length === 0 ||
      subStocks.some(stock => {
        const count = checkedCount(stock?.inventory);

        return count !== null && count >= quantity;
      });

    const sufficient =
      countryCode !== null &&
      verified &&
      cjStock !== null &&
      cjStock >= quantity &&
      hasSubWarehouseStock;

    return {
      countryCode: countryCode || "",
      cjWarehouseStock: cjStock,
      factoryStockReported: factoryStock,
      verifiedWarehouseFlag: verified,
      sufficientForQuantity: sufficient
    };
  });
}

async function checkCJWarehouseEligibility(body = {}) {
  ensurePreviewMode();

  const { checkoutId, tokenHash } = getCheckoutAccess(body);
  const expectedRevision = body.checkoutRevision;

  if (
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1
  ) {
    throw new CheckoutSessionError(
      "Valid checkout revision required",
      400
    );
  }

  // Read the authenticated, stored basket.
  // Never trust browser-supplied item details.
  const initial = await inShortTransaction(async client => {
    const checkout = await readLockedCheckout(
      client,
      checkoutId,
      tokenHash
    );

    assertCheckout(checkout, expectedRevision);

    const items = normaliseItems(checkout.checkout_request);
    const ids = items.map(item => item.variantId);

    const lookup = await client.query(`
      SELECT v.id, v.cj_variant_id, v.sku, p.name
      FROM cj_variants v
      JOIN cj_products p ON p.id = v.product_id
      WHERE v.id = ANY($1::integer[])
        AND p.status = 'draft'
    `, [ids]);

    if (lookup.rowCount !== ids.length) {
      throw new CheckoutSessionError(
        "Checkout contains unavailable variants",
        409
      );
    }

    const byId = new Map(
      lookup.rows.map(row => [Number(row.id), row])
    );

    return items.map(item => {
      const record = byId.get(item.variantId);

      if (
        !record ||
        !record.cj_variant_id ||
        typeof record.sku !== "string" ||
        !record.sku
      ) {
        throw new CheckoutSessionError(
          "CJ variant identity is unavailable",
          409
        );
      }

      return {
        variantId: item.variantId,
        quantity: item.quantity,
        name: record.name,
        sku: record.sku,
        cjVid: String(record.cj_variant_id)
      };
    });
  });

  // Do not hold a PostgreSQL transaction during remote CJ API calls.
  const results = [];

  for (const item of initial) {
    let warehouseRows = [];
    let errorMessage = null;

    try {
      const response = await cjRequest(
        `/product/variant/queryByVid?vid=${
          encodeURIComponent(item.cjVid)
        }&features=enable_inventory`,
        "GET"
      );

      const variant = unwrapVariant(response);

      if (
        !variant ||
        String(variant.vid) !== item.cjVid ||
        variant.variantSku !== item.sku
      ) {
        errorMessage =
          "CJ variant identity or inventory response could not be verified.";
      } else {
        warehouseRows = evaluateWarehouseRows(
          variant.inventories,
          item.quantity
        );

        if (!warehouseRows.length) {
          errorMessage =
            "CJ returned no usable warehouse inventory information.";
        }
      }
    } catch (error) {
      console.error(
        "CJ warehouse lookup failed for local variant",
        item.variantId,
        error.message
      );

      errorMessage =
        "Live CJ inventory could not be checked.";
    }

    const verifiedWarehouseCountries = [
      ...new Set(
        warehouseRows
          .filter(row => row.sufficientForQuantity)
          .map(row => row.countryCode)
      )
    ];

    results.push({
      variantId: item.variantId,
      name: item.name,
      sku: item.sku,
      quantity: item.quantity,
      verifiedWarehouseCountries,
      warehouses: warehouseRows,
      warehouseStockCandidate:
        !errorMessage &&
        verifiedWarehouseCountries.length > 0,
      error: errorMessage
    });
  }

  // Reject stale results if the checkout changed during CJ calls.
  await inShortTransaction(async client => {
    const latest = await readLockedCheckout(
      client,
      checkoutId,
      tokenHash
    );

    assertCheckout(latest, expectedRevision);
  });

  const first =
    results[0]?.verifiedWarehouseCountries || [];

  const commonCountries = first.filter(code =>
    results.every(item =>
      item.verifiedWarehouseCountries.includes(code)
    )
  );

  const candidate =
    results.length > 0 &&
    results.every(item =>
      item.warehouseStockCandidate === true
    ) &&
    commonCountries.length > 0;

  const blockers = [];

  if (!candidate) {
    blockers.push(
      "No common CJ warehouse country has verified stock sufficient for every checkout item."
    );
  }

  if (results.some(item => item.error)) {
    blockers.push(
      "One or more CJ inventory responses could not be verified."
    );
  }

  blockers.push(
    "Warehouse inventory countries are only candidates; actual dispatch origin and stock reservation are unconfirmed."
  );

  blockers.push(
    "Per-item goods values and matching shipping routes have not been verified for checkout."
  );

  blockers.push(
    "Final retail taxes have not been calculated and verified."
  );

  blockers.push(
    "CJ Stripe payments and supplier orders remain disabled."
  );

  return {
    success: true,
    mode: "cj_warehouse_stock_check",

    checkoutId,
    checkoutRevision: expectedRevision,
    checkedAt: new Date().toISOString(),

    items: results,
    commonWarehouseCountries: candidate
      ? commonCountries
      : [],

    warehouseStockCandidate: candidate,

    // Warehouse inventory is not sufficient to establish
    // the actual dispatch origin or confirm a final price.
    //
    // The payment guard must continue treating this evidence
    // as unavailable until separate, trusted server-side
    // shipping and pricing verification is implemented.
    originEvidenceStatus: "not_verified",
    verifiedOriginCheckoutEvidence: null,

    inventoryReserved: false,
    previewOnly: true,
    readyForPayment: false,
    paymentAllowed: false,

    stripePaymentIntentCreated: false,
    supplierOrderCreated: false,

    blockers
  };
}

module.exports = {
  checkCJWarehouseEligibility
};
