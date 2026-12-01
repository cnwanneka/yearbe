
"use strict";

// Trusted Yearbe bedsheet prices in GBP pence.
// Single bedsheet: £2.99
// Double bedsheet: £4.99

const BED_SHEET_PRICES_PENCE = Object.freeze({
  "White Fitted Single Bedsheet": 999,
  "White Fitted Double Bedsheet": 1199
});

class BedsheetBasketError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "BedsheetBasketError";
    this.status = status;
  }
}

function quoteBedsheetBasket(cart) {
  if (
    !Array.isArray(cart) ||
    cart.length < 1 ||
    cart.length > 2
  ) {
    throw new BedsheetBasketError(
      "Invalid bedsheet basket"
    );
  }

  const seen = new Set();
  let amountPence = 0;
  const items = [];

  for (const item of cart) {
    if (
      !item ||
      item.previewOnly === true ||
      (item.source && item.source !== "yearbe") ||
      !Object.prototype.hasOwnProperty.call(
        BED_SHEET_PRICES_PENCE,
        item.title
      ) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 20 ||
      seen.has(item.title)
    ) {
      throw new BedsheetBasketError(
        "Invalid or unsupported bedsheet item"
      );
    }

    seen.add(item.title);

    const unitPricePence =
      BED_SHEET_PRICES_PENCE[item.title];

    amountPence += unitPricePence * item.quantity;

    items.push({
      title: item.title,
      quantity: item.quantity,
      unitPricePence,
      price: (unitPricePence / 100).toFixed(2)
    });
  }

  items.sort((a, b) =>
    a.title.localeCompare(b.title)
  );

  return {
    items,
    amountPence
  };
}

module.exports = {
  BED_SHEET_PRICES_PENCE,
  BedsheetBasketError,
  quoteBedsheetBasket
};
