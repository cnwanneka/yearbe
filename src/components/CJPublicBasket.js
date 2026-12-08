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
  const requestRef = useRef(null);

  useEffect(() => () => {
    if (requestRef.current) requestRef.current.abort();
  }, []);

  useEffect(() => {
    const sync = () => {
      if (requestRef.current) requestRef.current.abort();
      setServerEstimate(null);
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

  function remove(id) {
    if (requestRef.current) requestRef.current.abort();
    setServerEstimate(null);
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
          <p>
            This is a sum of individual provisional quotes, not a combined
            shipping quotation or a final amount payable. CJ advises that
            CJPacket Ordinary is generally DDP for Great Britain, but it
            must apply to the actual shipping route. Yearbe retail VAT
            and final delivered pricing are not confirmed here.
          </p>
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
