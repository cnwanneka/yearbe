import React, { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import CJStripeSandboxCheckout from "./CJStripeSandboxCheckout";
import {
  readPublicCJBasket,
  removePublicCJBasketItem,
  PUBLIC_CJ_BASKET_EVENT
} from "./cjPublicBasketStore";

const BASE = (
  process.env.REACT_APP_PUBLIC_API_BASE_URL ||
  (process.env.NODE_ENV === "development" ? "http://localhost:3001" : "")
).replace(/\/+$/, "");

export default function CJPublicBasket() {
  const [items, setItems] = useState(readPublicCJBasket);
  const [postcode, setPostcode] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [serverEstimate, setServerEstimate] = useState(null);
  const [combinedTrial, setCombinedTrial] = useState(null);
  const [combinedWorking, setCombinedWorking] = useState(false);
  const [orderReadiness, setOrderReadiness] = useState(null);
  const [readinessWorking, setReadinessWorking] = useState(false);
  const requestRef = useRef(null);

  useEffect(() => () => {
    if (requestRef.current) requestRef.current.abort();
  }, []);

  useEffect(() => {
    const sync = () => {
      if (requestRef.current) requestRef.current.abort();
      setServerEstimate(null);
      setCombinedTrial(null);
      setOrderReadiness(null);
      setError("");
      setItems(readPublicCJBasket());
    };
    window.addEventListener(PUBLIC_CJ_BASKET_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(PUBLIC_CJ_BASKET_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const combined = items.length > 0 &&
    items.every(item => item.destination === items[0].destination);
  const estimatePence = items.reduce(
    (sum, item) => sum + Math.round(Number(item.estimatedTotalGBP) * 100), 0
  );

  const allHaveSamePostcode = items.every(
    item => !item.postcode || item.postcode.trim().toUpperCase() === postcode.trim().toUpperCase()
  );

  async function refreshEstimate() {
    if (!combined || !allHaveSamePostcode || !items.length || working) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setWorking(true);
    setError("");
    setServerEstimate(null);
    setCombinedTrial(null);
    setOrderReadiness(null);
    const timeout = setTimeout(() => controller.abort(), 60000);
    try {
      const response = await fetch(`${BASE}/api/public/cj/basket/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          destination: items[0].destination,
          postcode: postcode.trim(),
          items: items.map(item => ({
            variantId: item.variantId,
            quantity: item.quantity,
            shippingMethod: item.shippingMethod
          }))
        })
      });
      const data = await response.json();
      if (!response.ok || data.success !== true) {
        throw new Error(data.error || "Unable to refresh basket estimate.");
      }
      if (
        data.previewOnly !== true || data.paymentAllowed !== false ||
        data.readyForPayment !== false ||
        data.finalCustomerPayablePence !== null ||
        data.combinedFreightVerified !== false ||
        data.finalRetailTaxVerified !== false ||
        data.stripePaymentIntentCreated !== false ||
        data.supplierOrderCreated !== false ||
        data.currency !== "GBP" || data.destination !== items[0].destination ||
        !Array.isArray(data.lines) || data.lines.length !== items.length ||
        !/^(0|[1-9]\d*)\.\d{2}$/.test(data.estimatedTotalGBP)
      ) {
        throw new Error("The basket estimate response was invalid.");
      }
      if (!controller.signal.aborted) {
        setServerEstimate(data);
      }
    } catch (err) {
      if (requestRef.current === controller) {
        setError(controller.signal.aborted
          ? "The basket quote request timed out or was cancelled."
          : err.message);
      }
    } finally {
      clearTimeout(timeout);
      if (requestRef.current === controller) {
        requestRef.current = null;
        setWorking(false);
      }
    }
  }

  async function checkCombinedFreight() {
    if (!combined || !allHaveSamePostcode || items.length < 2 || combinedWorking || working ||
        (items[0].destination === "GB" && !postcode.trim())) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setCombinedWorking(true);
    setCombinedTrial(null);
    setError("");
    const timeout = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch(BASE + "/api/public/cj/basket/combined-freight-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          destination: items[0].destination,
          postcode: postcode.trim(),
          items: items.map(item => ({
            variantId: item.variantId,
            quantity: item.quantity,
            shippingMethod: item.shippingMethod
          }))
        })
      });
      const data = await res.json();
      if (!res.ok || data.success !== true) {
        throw new Error(data.error || "Combined freight trial unavailable.");
      }
      if (data.previewOnly !== true || data.paymentAllowed !== false ||
          data.readyForPayment !== false || data.finalCustomerPayablePence !== null ||
          data.finalRetailTaxVerified !== false ||
          data.combinedFreightVerified !== false ||
          data.parcelConsolidationConfirmed !== false ||
          data.stripePaymentIntentCreated !== false ||
          data.supplierOrderCreated !== false ||
          data.currency !== "GBP" ||
          !/^(0|[1-9]\d*)\.\d{2}$/.test(data.estimatedTotalGBP)) {
        throw new Error("Invalid combined CJ freight response.");
      }
      if (!controller.signal.aborted) setCombinedTrial(data);
    } catch (error) {
      if (requestRef.current === controller) {
        setError(controller.signal.aborted
          ? "Combined CJ freight request timed out."
          : error.message);
      }
    } finally {
      clearTimeout(timeout);
      if (requestRef.current === controller) {
        requestRef.current = null;
        setCombinedWorking(false);
      }
    }
  }

  async function inspectOrdering() {
    if (!combined || !allHaveSamePostcode || items.length === 0 ||
        readinessWorking || working || combinedWorking ||
        items[0].destination !== "GB" || !postcode.trim()) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setReadinessWorking(true);
    setOrderReadiness(null);
    setError("");
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(BASE + "/api/public/cj/basket/order-readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          items: items.map(item => ({
            variantId: item.variantId,
            quantity: item.quantity
          })),
          destination: items[0].destination,
          postcode: postcode.trim()
        })
      });
      const data = await response.json();
      if (!response.ok || data.success !== true) {
        throw new Error(data.error || "Order readiness unavailable.");
      }
      if (data.previewOnly !== true ||
          data.orderPlacementEnabled !== false ||
          data.paymentAllowed !== false ||
          data.supplierOrderCreated !== false ||
          data.finalCustomerPayablePence !== null ||
          !Array.isArray(data.lines) ||
          data.lines.length !== items.length ||
          !Array.isArray(data.releaseBlockers) ||
          data.releaseBlockers.length === 0) {
        throw new Error("Invalid order readiness response.");
      }
      if (!controller.signal.aborted) setOrderReadiness(data);
    } catch (error) {
      if (requestRef.current === controller) {
        setError(controller.signal.aborted
          ? "Order readiness check timed out."
          : error.message);
      }
    } finally {
      clearTimeout(timeout);
      if (requestRef.current === controller) {
        requestRef.current = null;
        setReadinessWorking(false);
      }
    }
  }

  function remove(id) {
    if (requestRef.current) requestRef.current.abort();
    setServerEstimate(null);
    setCombinedTrial(null);
    setOrderReadiness(null);
    setError("");
    removePublicCJBasketItem(id);
    setItems(readPublicCJBasket());
  }

  return (
    <main style={{ maxWidth: 920, margin: "30px auto", padding: 20 }}>
      <h1>Your CJ preview basket</h1>
      <p role="status">
        No orders or payments are accepted yet. Quotes are provisional and
        may expire. Your final price must be recalculated by the server.
      </p>
      {items.length === 0 ? (
        <p>Your basket is empty. <Link to="/shop">Browse products</Link>.</p>
      ) : (
        <>
          {items.map(item => (
            <article key={item.variantId} style={{
              display: "flex", flexWrap: "wrap", gap: 18,
              borderBottom: "1px solid #ddd", padding: "18px 0"
            }}>
              {item.imageUrl && (
                <img src={item.imageUrl} alt="" loading="lazy"
                  style={{ width: 110, height: 110, objectFit: "contain" }} />
              )}
              <div>
                <h2 style={{ fontSize: "1.1rem" }}>{item.title}</h2>
                <p>Option: {item.variantKey || item.variantId}</p>
                <p>Quantity: {item.quantity} · Destination: {item.destination}</p>
                <p>Estimated product and freight: £{item.estimatedTotalGBP}</p>
                <p>Shipping: {item.shippingMethod}</p>
                <p><Link to={`/shop/${item.productId}`}>Recheck price or prepare checkout review</Link></p>
                <button type="button" onClick={() => remove(item.variantId)}>
                  Remove
                </button>
              </div>
            </article>
          ))}
          <h2>Provisional total: £{(estimatePence / 100).toFixed(2)}</h2>
          {!combined && <p role="alert">
            Items have different delivery countries. A future combined
            checkout will require one delivery destination.
          </p>}
          <label htmlFor="cj-public-postcode">
            Delivery postcode / ZIP (required for the UK)
          </label>
          <div>
            <input
              id="cj-public-postcode"
              value={postcode}
              maxLength={20}
              placeholder="e.g. SW1A 1AA"
              onChange={event => {
                if (requestRef.current) requestRef.current.abort();
                setPostcode(event.target.value.toUpperCase());
                setServerEstimate(null);
                setCombinedTrial(null);
                setOrderReadiness(null);
                setError("");
              }}
              style={{ padding: 10, maxWidth: "100%" }}
            />
          </div>
          {!allHaveSamePostcode && (
            <p role="alert">Your item quotes used a different postcode.
              You can reselect the item and obtain a matching quote.</p>
          )}
          <button
            type="button"
            disabled={working || !combined || !allHaveSamePostcode ||
              (items[0].destination === "GB" && !postcode.trim())}
            onClick={refreshEstimate}
            style={{ marginTop: 12, padding: "10px 16px" }}
          >
            {working ? "Recalculating..." : "Refresh basket estimate"}
          </button>
          {error && <p role="alert">{error}</p>}
          {serverEstimate && (
            <section role="status" aria-label="Server refreshed basket estimate">
              <h2>Server-refreshed estimate: £{serverEstimate.estimatedTotalGBP}</h2>
              <p>{serverEstimate.message}</p>
              <p>Checked: {new Date(serverEstimate.checkedAt).toLocaleString("en-GB")}</p>
            </section>
          )}
          {combined && items.length >= 2 && (
            <section aria-label="Combined CJ freight trial">
              <h3>Combined CJ delivery trial</h3>
              <p>
                This uses one CJ freight request for the whole basket,
                independently of the per-item refresh. Items must share a
                shipping method. This does not establish a single parcel,
                DDP coverage or a final price.
              </p>
              <button type="button"
                disabled={combinedWorking || working || !allHaveSamePostcode ||
                  (items[0].destination === "GB" && !postcode.trim())}
                onClick={checkCombinedFreight}>
                {combinedWorking ? "Checking combined delivery..." :
                  "Estimate combined CJ delivery"}
              </button>
              {combinedTrial && (
                <div role="status">
                  <p><strong>Combined CJ trial estimate:
                    £{combinedTrial.estimatedTotalGBP}</strong></p>
                  <p>Shipping: {combinedTrial.shippingMethod}</p>
                  <p>{combinedTrial.message}</p>
                  <p>
                    Stripe sandbox continues to use independent per-item
                    estimates. This trial is not used for payment.
                  </p>
                </div>
              )}
            </section>
          )}
          <p>
            This is a sum of individual provisional quotes, not a combined
            shipping quotation or a final amount payable. CJ advises that
            CJPacket Ordinary is generally DDP for Great Britain, but it
            must apply to the actual shipping route. Yearbe retail VAT
            and final delivered pricing are not confirmed here.
          </p>
          {process.env.NODE_ENV === "development" && combined &&
            items[0].destination === "GB" && (
            <section aria-label="Ordering readiness" style={{ marginTop: 22 }}>
              <h3>Product ordering readiness</h3>
              <p>See what must be resolved before Yearbe can accept paid orders.</p>
              <button type="button"
                onClick={inspectOrdering}
                disabled={readinessWorking || working || combinedWorking ||
                  !allHaveSamePostcode || !postcode.trim()}>
                {readinessWorking ? "Checking readiness..." :
                  "Check ordering readiness"}
              </button>
              {orderReadiness && (
                <div role="status">
                  <p><strong>Live ordering: not enabled</strong></p>
                  {orderReadiness.lines.map(line => (
                    <p key={line.variantId}>
                      Variant {line.variantId}: {line.blockers.length
                        ? line.blockers.join("; ").replaceAll("_", " ")
                        : "Stock and cost checks passed; further approvals needed"}
                    </p>
                  ))}
                  <p>Remaining launch requirements:
                    {" " + orderReadiness.releaseBlockers
                      .join("; ").replaceAll("_", " ")}
                  </p>
                </div>
              )}
            </section>
          )}
          {process.env.NODE_ENV === "development" && serverEstimate && (
            <CJStripeSandboxCheckout
              key={serverEstimate.checkedAt}
              items={items}
              destination={items[0].destination}
              postcode={postcode}
              previousEstimateGBP={serverEstimate.estimatedTotalGBP}
            />
          )}
          <button type="button" disabled>
            Live Stripe checkout — unavailable until taxes, shipping
            and fulfilment have been approved
          </button>
          <p><Link to="/shop">Continue shopping</Link></p>
        </>
      )}
    </main>
  );
}
