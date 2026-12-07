// Provisional CJ shopping basket. No client-side value is trusted for payment.
const KEY = "yearbe_public_cj_basket_v1";
const EVENT = "yearbe:public-cj-basket";
const MAX_LINES = 5;

function valid(item) {
  return item && Number.isSafeInteger(item.productId) && item.productId > 0 &&
    Number.isSafeInteger(item.variantId) && item.variantId > 0 &&
    Number.isInteger(item.quantity) && item.quantity >= 1 && item.quantity <= 20 &&
    typeof item.title === "string" && item.title.length > 0 &&
    typeof item.destination === "string" && /^[A-Z]{2}$/.test(item.destination) &&
    typeof item.shippingMethod === "string" && item.shippingMethod.length > 0 &&
    typeof item.estimatedTotalGBP === "string" &&
    /^(0|[1-9]\\d*)\\.\\d{2}$/.test(item.estimatedTotalGBP) &&
    Number(item.estimatedTotalGBP) > 0;
}

export function readPublicCJBasket() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    return raw.filter(item => {
      if (!valid(item)) return false;
      const key = String(item.variantId);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, MAX_LINES);
  } catch {
    return [];
  }
}

function write(items) {
  window.localStorage.setItem(KEY, JSON.stringify(items));
  window.dispatchEvent(new Event(EVENT));
}

export function addPublicCJBasketItem(item) {
  if (!valid(item)) throw new Error("Please calculate a fresh, valid quote first.");
  const list = readPublicCJBasket();
  const index = list.findIndex(x => x.variantId === item.variantId);
  if (index < 0 && list.length >= MAX_LINES) {
    throw new Error("The preview basket supports up to five product options.");
  }
  // Replace an old quote for the same variant, rather than adding stale totals.
  if (index >= 0) list[index] = item;
  else list.push(item);
  write(list);
}

export function removePublicCJBasketItem(variantId) {
  write(readPublicCJBasket().filter(item => item.variantId !== variantId));
}

export const PUBLIC_CJ_BASKET_EVENT = EVENT;
