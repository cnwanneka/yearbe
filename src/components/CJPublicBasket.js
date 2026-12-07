import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  readPublicCJBasket,
  removePublicCJBasketItem,
  PUBLIC_CJ_BASKET_EVENT
} from "./cjPublicBasketStore";

export default function CJPublicBasket() {
  const [items, setItems] = useState(readPublicCJBasket);

  useEffect(() => {
    const sync = () => setItems(readPublicCJBasket());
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

  function remove(id) {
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
          <p>
            This is a sum of individual provisional quotes, not a combined
            shipping quotation or a final amount payable. CJ advises that
            CJPacket Ordinary is generally DDP for Great Britain, but it
            must apply to the actual shipping route. Yearbe retail VAT
            and final delivered pricing are not confirmed here.
          </p>
          <button type="button" disabled>
            Stripe checkout — not available until final review
          </button>
          <p><Link to="/shop">Continue shopping</Link></p>
        </>
      )}
    </main>
  );
}
