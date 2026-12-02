
import React, { useEffect, useRef, useState } from "react";
import CJDeliveryAddress from "./CJDeliveryAddress";

const BASE = (
  process.env.REACT_APP_PUBLIC_API_BASE_URL ||
  (process.env.NODE_ENV === "development" ? "http://localhost:3001" : "")
).replace(/\/+$/, "");
const CHECKOUT_API = `${BASE}/api/public/cj/checkout`;
const FULFILMENT_API = `${BASE}/api/public/cj/fulfilment`;

// No card collection or supplier order. All steps are review-only.
export default function CJCheckoutReview({
  quote,
  variantId,
  quantity,
  destination,
  postcode
}) {
  const [working, setWorking] = useState(false);
  const [planWorking, setPlanWorking] = useState(false);
  const [error, setError] = useState("");
  const [planError, setPlanError] = useState("");
  const [review, setReview] = useState(null);
  const [plan, setPlan] = useState(null);
  const reviewController = useRef(null);
  const planController = useRef(null);

  useEffect(() => {
    if (reviewController.current) reviewController.current.abort();
    if (planController.current) planController.current.abort();
    setWorking(false);
    setPlanWorking(false);
    setError("");
    setPlanError("");
    setReview(null);
    setPlan(null);
  }, [quote]);

  useEffect(() => () => {
    if (reviewController.current) reviewController.current.abort();
    if (planController.current) planController.current.abort();
  }, []);

  async function prepareCheckout() {
    if (!quote || working || !variantId) return;
    const controller = new AbortController();
    reviewController.current = controller;
    setWorking(true);
    setError("");
    setPlanError("");
    setReview(null);
    setPlan(null);
    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      const response = await fetch(`${CHECKOUT_API}/prepare`, {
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
        typeof data.checkoutToken !== "string" ||
        !/^[0-9a-f]{64}$/.test(data.checkoutToken) ||
        !Array.isArray(data.blockers)
      ) {
        throw new Error("Invalid checkout review response.");
      }
      if (!controller.signal.aborted) setReview(data);
    } catch (err) {
      if (reviewController.current === controller) {
        setError(controller.signal.aborted
          ? "Checkout review was interrupted. Please try again."
          : err.message);
      }
    } finally {
      clearTimeout(timeout);
      if (reviewController.current === controller) {
        reviewController.current = null;
        setWorking(false);
      }
    }
  }

  async function prepareFulfilment() {
    if (!review || planWorking) return;
    const controller = new AbortController();
    planController.current = controller;
    setPlanWorking(true);
    setPlanError("");
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch(`${FULFILMENT_API}/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          checkoutId: review.checkoutId,
          checkoutToken: review.checkoutToken
        })
      });
      const data = await response.json();
      if (!response.ok || data.success !== true) {
        throw new Error(data.error || "Supplier plan is unavailable.");
      }
      if (
        data.checkoutId !== review.checkoutId ||
        data.status !== "blocked_pending_compliance" ||
        data.paymentAllowed !== false ||
        data.readyForPayment !== false ||
        data.dispatchAllowed !== false ||
        data.supplierOrderCreated !== false ||
        data.cjOrderId !== null ||
        !Array.isArray(data.blockers)
      ) {
        throw new Error("Invalid fulfilment preparation response.");
      }
      if (!controller.signal.aborted) setPlan(data);
    } catch (err) {
      if (planController.current === controller) {
        setPlanError(controller.signal.aborted
          ? "Supplier preparation was interrupted. Please try again."
          : err.message);
      }
    } finally {
      clearTimeout(timeout);
      if (planController.current === controller) {
        planController.current = null;
        setPlanWorking(false);
      }
    }
  }

  return (
    <section aria-label="CJ checkout review" className="cj-quote-container">
      <h2>Review checkout</h2>
      <p className="cj-quote-note">
        Recheck the price and shipping for a 15-minute checkout review.
        No payment will be taken.
      </p>
      <button
        type="button"
        className="cj-calculate-button"
        onClick={prepareCheckout}
        disabled={working || planWorking || (destination === "GB" && !postcode.trim())}
      >
        {working ? "Preparing checkout review..." : "Prepare checkout (no payment)"}
      </button>
      {destination === "GB" && !postcode.trim() && (
        <p className="cj-quote-note">Enter a UK postcode above first.</p>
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
          </p>
          {review.estimatedTotalGBP !== quote.estimatedTotalGBP && (
            <p role="alert">The supplier estimate has changed; the newer amount appears above.</p>
          )}
          <p><strong>Shipping:</strong> {review.shippingMethod}</p>
          <p><strong>Expires:</strong> {new Date(review.expiresAt).toLocaleString("en-GB")}</p>
          <p><strong>Before purchases can open:</strong></p>
          <ul>
            {review.blockers.map((reason, i) => <li key={i}>{reason}</li>)}
          </ul>

          <button
            type="button"
            className="cj-calculate-button"
            onClick={prepareFulfilment}
            disabled={planWorking || new Date(review.expiresAt).getTime() <= Date.now()}
          >
            {planWorking
              ? "Preparing supplier plan..."
              : "Prepare CJ fulfilment plan (no order)"}
          </button>
          {planError && <p role="alert" className="cj-quote-error">{planError}</p>}
        </div>
      )}

      {plan && (
        <>
          <div className="cj-quote-result" role="status">
            <h3>CJ supplier-order plan saved</h3>
            <p><strong>Yearbe supplier reference:</strong> {plan.orderNumber}</p>
            <p><strong>Status:</strong> Blocked pending compliance and payment</p>
            <p><strong>Destination:</strong> {plan.destination}</p>
            <p><strong>Shipping:</strong> {plan.shippingMethod}</p>
            <p><strong>Provisional total:</strong> £{plan.estimatedTotalGBP}</p>
            {plan.reused && <p>The existing plan was reused; no duplicate was created.</p>}
            <p><strong>Still required:</strong></p>
            <ul>
              {plan.blockers.map((reason, i) => <li key={i}>{reason}</li>)}
            </ul>
            <p className="cj-quote-note">
              No supplier order, payment, shipment or stock reservation exists.
              This record is for preparation only.
            </p>
          </div>
          <CJDeliveryAddress
            key={review.checkoutId}
            review={review}
            plan={plan}
            destination={destination}
            postcode={postcode}
          />
        </>
      )}
    </section>
  );
}
