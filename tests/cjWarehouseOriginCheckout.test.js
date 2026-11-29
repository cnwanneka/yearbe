
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assessWarehouseOriginCheckout } = require('../services/cjWarehouseOriginCheckout');

function item(origin, unitGoodsValuePence, extra = {}) {
  return {
    variantId: 'variant-test', quantity: 1, unitGoodsValuePence,
    lineDiscountPence: 0, dispatchCountryCode: origin,
    dispatchOriginConfirmed: true, freshStockConfirmed: true,
    freightConfirmed: true, freightOriginCountryCode: origin,
    ...extra,
  };
}
const check = (items, extra = {}) => assessWarehouseOriginCheckout({
  destinationRegion: 'GB', items, ...extra,
});
const codes = (result) => result.reasons.map((reason) => reason.code);

test('UK warehouse goods over £135 are not subject to overseas cap', () => {
  const result = check([item('GB', 30_000)]);
  assert.equal(result.eligibleForFurtherReview, true);
  assert.equal(result.ukGoodsValuePence, 30_000);
  assert.equal(result.overseasGoodsValuePence, 0);
  assert.equal(result.paymentAllowed, false);
});

test('overseas basket at exactly £135 passes this value cap, but cannot take payment', () => {
  const result = check([item('CN', 13_500)]);
  assert.equal(result.eligibleForFurtherReview, true);
  assert.equal(result.paymentAllowed, false);
});

test('overseas goods at £135.01 are blocked for further review', () => {
  assert.ok(codes(check([item('CN', 13_501)])).includes('OVERSEAS_GOODS_OVER_135'));
});

test('mixed basket only counts confirmed overseas goods for this policy', () => {
  const result = check([item('GB', 30_000), item('CN', 10_000)]);
  assert.equal(result.eligibleForFurtherReview, true);
  assert.equal(result.ukGoodsValuePence, 30_000);
  assert.equal(result.overseasGoodsValuePence, 10_000);
});

test('multiple overseas origins are summed conservatively; no parcel splitting bypass', () => {
  const result = check([item('CN', 8_000), item('US', 6_000)]);
  assert.ok(codes(result).includes('OVERSEAS_GOODS_OVER_135'));
});

test('line discount and order-wide discount are deducted before threshold', () => {
  const result = check([item('CN', 15_000, {lineDiscountPence: 500})], {orderDiscountPence: 1_000});
  assert.equal(result.overseasGoodsValuePence, 13_500);
  assert.equal(result.eligibleForFurtherReview, true);
});

test('a basket-wide discount is apportioned proportionally across UK and overseas items', () => {
  const result = check([item('GB', 5_000), item('CN', 15_000)], {orderDiscountPence: 2_000});
  assert.equal(result.ukGoodsValuePence, 4_500);
  assert.equal(result.overseasGoodsValuePence, 13_500);
});

test('unconfirmed warehouse is blocked even if marked GB', () => {
  const result = check([item('GB', 1_000, {dispatchOriginConfirmed: false})]);
  assert.ok(codes(result).includes('ORIGIN_UNCONFIRMED'));
});

test('a product with only factory stock is not considered fulfilment-ready', () => {
  const result = check([item('CN', 1_000, {freshStockConfirmed: false})]);
  assert.ok(codes(result).includes('STOCK_UNCONFIRMED'));
});

test('a freight route from the wrong origin is blocked', () => {
  const result = check([item('GB', 1_000, {freightOriginCountryCode: 'CN'})]);
  assert.ok(codes(result).includes('FREIGHT_UNCONFIRMED'));
});

test('NI and international orders wait for separate rules', () => {
  assert.ok(codes(check([item('GB', 1_000)], {destinationRegion: 'NI'})).includes('DESTINATION_RULES_PENDING'));
  assert.ok(codes(check([item('CN', 1_000)], {destinationRegion: 'INTERNATIONAL'})).includes('DESTINATION_RULES_PENDING'));
});

test('invalid discounts and empty carts fail closed', () => {
  assert.ok(codes(check([])).includes('EMPTY_BASKET'));
  assert.ok(codes(check([item('CN', 1_000)], {orderDiscountPence: 2_000})).includes('INVALID_DISCOUNT'));
});
