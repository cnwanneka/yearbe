
import React, { useEffect, useRef, useState } from "react";

const BASE = (
  process.env.REACT_APP_PUBLIC_API_BASE_URL ||
  (process.env.NODE_ENV === "development" ? "http://localhost:3001" : "")
).replace(/\/+$/, "");
const API = `${BASE}/api/public/cj/checkout`;

// This is a read-only customer review step. It does NOT collect card data,
// enter an order, enable Stripe, or place a CJdropshipping supplier order.
export default function CJCheckoutReview({
  quote,
  variantId,
  quantity,
  destination,
  postcode
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState(null);
  const requestController = useRef(null);

  useEffect(() => () => {
    if (requestController.current) requestController.current.abort();
  }, []);

  async function prepareCheckout() {
    if (!quote || working || !variantId) return;

    const controller = new AbortController();
    requestController.current = controller;
    setWorking(true);
    setError("");
    setReview(null);

    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(`${API}/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          variantId: Number(variantId),
          quantity,
          destination,
          postcode: postcode.trim(),
          shippingMethod: quote.shippingMethod
        })
      });
      const data = await response.json();

      if (!response.ok || data.success !== true) {
        throw new Error(data.error || "Checkout review is unavailable.");
      }
      if (
        data.status !== "review_required" ||
        data.paymentAllowed !== false ||
        data.readyForPayment !== false ||
        data.finalCustomerPayablePence !== null ||
        data.stripePaymentIntentCreated !== false ||
        data.supplierOrderCreated !== false ||
        data.quantity !== quantity ||
        data.destination !== destination ||
        data.currency !== "GBP" ||
        !/^(0|[1-9]\d*)\.\d{2}$/.test(data.estimatedTotalGBP) ||
        !Array.isArray(data.blockers)
      ) {
        throw new Error("Invalid checkout review response.");
      }

      if (!controller.signal.aborted) setReview(data);
    } catch (err) {
      if (requestController.current === controller) {
        setError(
          controller.signal.aborted
            ? "Checkout review timed out. Please try again."
            : err.message
        );
      }
    } finally {
      clearTimeout(timeout);
      if (requestController.current === controller) {
        requestController.current = null;
        setWorking(false);
      }
    }
  }

  return (
    <section aria-label="CJ checkout review" className="cj-quote-container">
      <h2>Review checkout</h2>
      <p className="cj-quote-note">
        The next step rechecks the latest supplier price and shipping method
        and prepares a 15-minute review. No payment will be taken.
      </p>

      <button
        type="button"
        className="cj-calculate-button"
        onClick={prepareCheckout}
        disabled={working || (destination === "GB" && !postcode.trim())}
      >
        {working ? "Preparing checkout review..." : "Prepare checkout (no payment)"}
      </button>

      {destination === "GB" && !postcode.trim() && (
        <p className="cj-quote-note">
          Enter a UK postcode above to prepare a checkout review.
        </p>
      )}
      {error && <p role="alert" className="cj-quote-error">{error}</p>}

      {review && (
        <div className="cj-quote-result" role="status">
          <h3>Checkout preparation created</h3>
          <p><strong>Reference:</strong> {review.checkoutId}</p>
          <p><strong>Status:</strong> Awaiting final pricing and fulfilment review</p>
          <p className="cj-quote-price">£{review.estimatedTotalGBP}</p>
          <p className="cj-quote-note">
            Estimated total including trial freight, not the amount payable.
            Applicable taxes and final import or delivery fees have not been approved.
          </p>
          {review.estimatedTotalGBP !== quote.estimatedTotalGBP && (
            <p role="alert">
              The supplier quotation changed since your earlier estimate.
              The newer amount appears above.
            </p>
          )}
          <p><strong>Shipping:</strong> {review.shippingMethod}</p>
          <p><strong>Review expires:</strong> {new Date(review.expiresAt).toLocaleString("en-GB")}</p>
          <p><strong>Before purchases can open:</strong></p>
          <ul>
            {review.blockers.map((reason, i) => <li key={i}>{reason}</li>)}
          </ul>
          <p className="cj-quote-note">
            This reference is for review only. It is not a purchase or a
            reservation of stock, and no customer card details are collected.
          </p>
        </div>
      )}
    </section>
  );
}
