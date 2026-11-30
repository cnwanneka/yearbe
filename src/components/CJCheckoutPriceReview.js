
"use strict";

import React, { useEffect, useRef, useState } from "react";

const PRICE_REVIEW_URL =
  "http://localhost:3001/api/cj/checkout/price-review";
const REQUEST_TIMEOUT_MS = 25000;

function displayGBP(pence) {
  return Number.isSafeInteger(pence) && pence >= 0
    ? `£${(pence / 100).toFixed(2)}`
    : "Not verified";
}

function assertPriceReview(data, checkoutId, checkoutRevision) {
  if (
    data?.success !== true ||
    data.mode !== "cj_checkout_price_integrity_preview" ||
    data.status !== "retail_allocation_required" ||
    data.checkoutId !== checkoutId ||
    data.checkoutRevision !== checkoutRevision ||
    data.currency !== "GBP" ||
    !Number.isSafeInteger(data.trustedQuotedTotalPence) ||
    data.trustedQuotedTotalPence <= 0 ||
    data.quotedTotalIncludesEstimatedDelivery !== true ||
    data.priceDisplayPolicy !== "delivery_included" ||
    data.deliveryIncludedInDisplayedPrice !== true ||
    data.provisionalDeliveredTotalPence !==
      data.trustedQuotedTotalPence ||
    data.additionalDeliveryChargePence !== 0 ||
    data.customerRetailGoodsTotalPence !== null ||
    data.customerRetailDeliveryTotalPence !== null ||
    data.consignmentIntrinsicGoodsValuePence !== null ||
    data.finalRetailTaxPence !== null ||
    data.finalCustomerPayablePence !== null ||
    data.retailGoodsAndDeliveryAllocationVerified !== false ||
    data.finalRetailTaxVerified !== false ||
    data.inventoryReserved !== false ||
    data.previewOnly !== true ||
    data.readOnly !== true ||
    data.readyForPayment !== false ||
    data.paymentAllowed !== false ||
    data.stripePaymentIntentCreated !== false ||
    data.supplierOrderCreated !== false ||
    !Array.isArray(data.lines) ||
    data.lines.length === 0 ||
    !Array.isArray(data.blockers) ||
    !data.blockers.every(blocker => typeof blocker === "string")
  ) {
    throw new Error("Invalid delivery-included preview response");
  }

  let calculatedTotal = 0;
  const seen = new Set();

  for (const line of data.lines) {
    if (
      !Number.isSafeInteger(line?.variantId) ||
      seen.has(line.variantId) ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity <= 0 ||
      typeof line.shippingMethod !== "string" ||
      !line.shippingMethod.trim() ||
      !Number.isSafeInteger(line.quotedLineTotalPence) ||
      line.quotedLineTotalPence <= 0 ||
      line.provisionalDeliveredLinePricePence !==
        line.quotedLineTotalPence ||
      line.deliveryIncludedInDisplayedPrice !== true ||
      line.additionalDeliveryChargePence !== 0 ||
      line.customerRetailGoodsPence !== null ||
      line.customerRetailDeliveryPence !== null ||
      line.finalRetailTaxPence !== null
    ) {
      throw new Error("Invalid delivery-included checkout line");
    }

    seen.add(line.variantId);
    calculatedTotal += line.quotedLineTotalPence;

    if (!Number.isSafeInteger(calculatedTotal)) {
      throw new Error("Invalid checkout total");
    }
  }

  if (calculatedTotal !== data.trustedQuotedTotalPence) {
    throw new Error("Checkout lines do not match the trusted total");
  }
}

export default function CJCheckoutPriceReview({
  checkoutId,
  checkoutRevision,
  checkoutToken,
  enabled = false
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState(null);
  const activeRequest = useRef(null);

  useEffect(() => {
    activeRequest.current?.abort();
    setError("");
    setReport(null);
  }, [checkoutId, checkoutRevision, enabled]);

  useEffect(() => () => activeRequest.current?.abort(), []);

  const activeReport =
    enabled &&
    report?.checkoutId === checkoutId &&
    report?.checkoutRevision === checkoutRevision
      ? report
      : null;

  async function reviewPrice() {
    if (
      process.env.NODE_ENV !== "development" ||
      !enabled ||
      !checkoutId ||
      !checkoutToken ||
      !Number.isSafeInteger(checkoutRevision) ||
      checkoutRevision < 1 ||
      loading ||
      activeRequest.current
    ) {
      return;
    }

    const controller = new AbortController();
    activeRequest.current = controller;
    setLoading(true);
    setError("");
    setReport(null);

    const timeoutId = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT_MS
    );

    try {
      const response = await fetch(PRICE_REVIEW_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({
          checkoutId,
          checkoutRevision,
          checkoutToken
        }),
        signal: controller.signal
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data?.error || "Price review unavailable");
      }

      assertPriceReview(data, checkoutId, checkoutRevision);

      if (
        !controller.signal.aborted &&
        activeRequest.current === controller
      ) {
        setReport(data);
      }
    } catch (requestError) {
      if (activeRequest.current === controller) {
        setError(
          controller.signal.aborted
            ? "Price review cancelled or timed out. Try again."
            : requestError.message || "Price review unavailable"
        );
      }
    } finally {
      clearTimeout(timeoutId);
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <section
      aria-label="CJ delivery-included preview price review"
      style={{
        marginTop: 20,
        padding: 16,
        border: "1px solid #b7d3e5",
        borderRadius: 8,
        backgroundColor: "#f8fbff"
      }}
    >
      <h4>Delivery-Included Price Review — Preview Only</h4>

      <p>
        Yearbe's selected policy is one provisional product price
        including estimated delivery, with no separate delivery fee.
        This is not a VAT assessment or a payable checkout.
      </p>

      <button
        type="button"
        onClick={reviewPrice}
        disabled={!enabled || loading || Boolean(activeRequest.current)}
      >
        {loading ? "Checking Delivered Price..." : "Review Delivered Price"}
      </button>

      {!enabled && (
        <p>A valid, unexpired preview checkout is required.</p>
      )}

      {error && <p role="alert">{error}</p>}

      {activeReport && (
        <div role="status" style={{ marginTop: 14 }}>
          <p>
            <strong>Price integrity:</strong>{" "}
            Provisional delivered-price lines match the stored total.
          </p>

          <p>
            <strong>Provisional price including delivery:</strong>{" "}
            {displayGBP(activeReport.provisionalDeliveredTotalPence)}
          </p>

          <p>
            <strong>Extra delivery fee added:</strong>{" "}
            {displayGBP(activeReport.additionalDeliveryChargePence)}
          </p>

          <p>
            <strong>Checkout revision:</strong>{" "}
            {activeReport.checkoutRevision}
          </p>

          <ul>
            {activeReport.lines.map(line => (
              <li key={line.variantId}>
                Variant {line.variantId}, quantity {line.quantity}
                {" — "}{displayGBP(line.provisionalDeliveredLinePricePence)}
                {" "}(estimated delivery included, {line.shippingMethod})
                {line.requiresProcurement
                  ? "; supplier procurement required"
                  : ""}
              </li>
            ))}
          </ul>

          <p>
            <strong>Separate goods-only customs value:</strong>{" "}
            Not determined
          </p>

          <p>
            <strong>Final VAT and customer-payable price:</strong>{" "}
            Not verified
          </p>

          <p>
            <strong>Payment allowed:</strong> No
          </p>

          <p>
            Included delivery costs cannot automatically be excluded
            when assessing a UK import consignment's intrinsic value.
            The appropriate customs and VAT treatment needs review.
          </p>

          <p><strong>Outstanding requirements:</strong></p>
          <ul>
            {activeReport.blockers.map((blocker, index) => (
              <li key={index}>{blocker}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
