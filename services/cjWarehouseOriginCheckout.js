
'use strict';

// Development-preview decision aid. This module NEVER authorises payment.
// Call it ONLY with values rebuilt/verified by the server (not customer JSON).
// Money amounts are integer GBP pence, excluding separately itemised shipping,
// insurance, and identifiable tax. Discounts must also be expressed in pence.
const GB_OVERSEAS_GOODS_LIMIT_PENCE = 13_500;

function blocked(code, message) {
  return { code, message };
}

function countryCode(value) {
  return typeof value === 'string' && /^[A-Za-z]{2}$/.test(value.trim())
    ? value.trim().toUpperCase()
    : null;
}

function money(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function baseResult(reasons, extras = {}) {
  return {
    previewOnly: true,
    paymentAllowed: false,
    eligibleForFurtherReview: reasons.length === 0,
    reasons,
    ...extras,
  };
}

// Split a basket-wide discount proportionally by pre-tax goods value.
// Largest-remainder apportionment ensures every penny is allocated, avoiding
// rounding loopholes in the £135 threshold calculation.
function allocateDiscountPence(values, discountPence) {
  const total = values.reduce((a, b) => a + BigInt(b), 0n);
  if (discountPence === 0) return values.map(() => 0);
  if (total === 0n || BigInt(discountPence) > total) {
    throw new Error('Invalid order discount');
  }

  const shares = values.map((value, index) => {
    const numerator = BigInt(discountPence) * BigInt(value);
    return {
      index,
      amount: Number(numerator / total),
      remainder: numerator % total,
    };
  });

  let remaining = discountPence - shares.reduce((sum, s) => sum + s.amount, 0);
  const priority = [...shares].sort((a, b) => {
    if (a.remainder === b.remainder) return a.index - b.index;
    return a.remainder > b.remainder ? -1 : 1;
  });
  for (const share of priority) {
    if (remaining === 0) break;
    share.amount += 1;
    remaining -= 1;
  }
  return shares.map((share) => share.amount);
}

/**
 * @param {object} request
 * @param {'GB'|'NI'|'INTERNATIONAL'} request.destinationRegion
 *   GB means Great Britain ONLY (England, Scotland, Wales), not all of the UK.
 *   Region must be determined from a validated destination address on server.
 * @param {Array} request.items
 * @param {number} request.orderDiscountPence Default 0. Server-approved coupon.
 *
 * Per item: variantId, quantity (1..20), unitGoodsValuePence,
 * lineDiscountPence (default 0), dispatchCountryCode (ISO2: GB, CN, ...),
 * dispatchOriginConfirmed, freshStockConfirmed, freightConfirmed,
 * freightOriginCountryCode. Only positive, independently confirmed evidence
 * qualifies. The freight origin must match the confirmed dispatch origin.
 */
function assessWarehouseOriginCheckout(request) {
  const reasons = [];
  if (!request || !Array.isArray(request.items) || request.items.length === 0) {
    return baseResult([blocked('EMPTY_BASKET', 'No checkout items provided.')]);
  }
  if (!['GB', 'NI', 'INTERNATIONAL'].includes(request.destinationRegion)) {
    return baseResult([blocked('INVALID_DESTINATION', 'Destination region must be confirmed by the server.')]);
  }
  const orderDiscountPence = request.orderDiscountPence ?? 0;
  if (!money(orderDiscountPence)) {
    return baseResult([blocked('INVALID_DISCOUNT', 'Order discount must be a non-negative integer in pence.')]);
  }

  const lines = [];
  for (let i = 0; i < request.items.length; i += 1) {
    const item = request.items[i];
    if (!item || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 20 ||
        !money(item.unitGoodsValuePence) || !money(item.lineDiscountPence ?? 0)) {
      return baseResult([blocked('INVALID_ITEM', `Item ${i + 1} has invalid quantity or money values.`)]);
    }
    const gross = item.unitGoodsValuePence * item.quantity;
    const lineDiscount = item.lineDiscountPence ?? 0;
    if (!money(gross) || lineDiscount > gross) {
      return baseResult([blocked('INVALID_ITEM', `Item ${i + 1} has an invalid line discount or price.`)]);
    }
    const confirmedCountry = item.dispatchOriginConfirmed === true
      ? countryCode(item.dispatchCountryCode) : null;
    const origin = !confirmedCountry ? 'UNCONFIRMED' : confirmedCountry === 'GB' ? 'UK' : 'OVERSEAS';
    lines.push({
      variantId: item.variantId ?? null,
      origin,
      dispatchCountryCode: confirmedCountry,
      preOrderDiscountPence: gross - lineDiscount,
      item,
      itemNumber: i + 1,
    });
  }

  const basketValue = lines.reduce((sum, line) => sum + BigInt(line.preOrderDiscountPence), 0n);
  if (basketValue > BigInt(Number.MAX_SAFE_INTEGER) || BigInt(orderDiscountPence) > basketValue) {
    return baseResult([blocked('INVALID_DISCOUNT', 'The order discount exceeds the goods value.')]);
  }
  if (basketValue === 0n || BigInt(orderDiscountPence) === basketValue) {
    return baseResult([blocked('ZERO_VALUE_BASKET', 'Checkout requires a positive goods value.')]);
  }

  const apportioned = allocateDiscountPence(lines.map((line) => line.preOrderDiscountPence), orderDiscountPence);
  let ukPence = 0;
  let overseasPence = 0;
  let unconfirmedPence = 0;

  const reviewedItems = lines.map((line, index) => {
    const goodsValuePence = line.preOrderDiscountPence - apportioned[index];
    if (line.origin === 'UK') ukPence += goodsValuePence;
    if (line.origin === 'OVERSEAS') overseasPence += goodsValuePence;
    if (line.origin === 'UNCONFIRMED') unconfirmedPence += goodsValuePence;

    if (line.origin === 'UNCONFIRMED') {
      reasons.push(blocked('ORIGIN_UNCONFIRMED', `Item ${line.itemNumber}: confirmed dispatch warehouse is missing.`));
    }
    if (line.item.freshStockConfirmed !== true) {
      reasons.push(blocked('STOCK_UNCONFIRMED', `Item ${line.itemNumber}: fresh fulfilment stock is unconfirmed.`));
    }
    if (line.item.freightConfirmed !== true ||
        !line.dispatchCountryCode ||
        countryCode(line.item.freightOriginCountryCode) !== line.dispatchCountryCode) {
      reasons.push(blocked('FREIGHT_UNCONFIRMED', `Item ${line.itemNumber}: confirmed freight route and dispatch origin do not match.`));
    }
    return {
      variantId: line.variantId,
      origin: line.origin,
      dispatchCountryCode: line.dispatchCountryCode,
      goodsValuePence,
    };
  });

  // This is a conservative BUSINESS POLICY while import/DDP-VAT arrangements
  // are unverified, NOT a claim that sales above £135 are legally prohibited.
  if (request.destinationRegion === 'GB' && overseasPence > GB_OVERSEAS_GOODS_LIMIT_PENCE) {
    reasons.push(blocked('OVERSEAS_GOODS_OVER_135', 'Overseas-dispatched goods exceed £135 after discounts (excluding separately itemised shipping and insurance).'));
  }
  if (request.destinationRegion !== 'GB') {
    reasons.push(blocked('DESTINATION_RULES_PENDING', 'Northern Ireland and international tax/import rules are not yet approved for checkout.'));
  }

  return baseResult(reasons, {
    destinationRegion: request.destinationRegion,
    overseasGoodsValuePence: overseasPence,
    ukGoodsValuePence: ukPence,
    unconfirmedGoodsValuePence: unconfirmedPence,
    goodsValuePence: overseasPence + ukPence + unconfirmedPence,
    reviewedItems,
    policyOverseasLimitPence: GB_OVERSEAS_GOODS_LIMIT_PENCE,
  });
}

module.exports = { assessWarehouseOriginCheckout, GB_OVERSEAS_GOODS_LIMIT_PENCE };
