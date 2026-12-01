
import React, { useContext } from "react";
import { CartContext } from "./CartContext";

// Display only. The server remains authoritative for payment totals.
const DISPLAY_PRICES_PENCE = Object.freeze({
  "White Fitted Single Bedsheet": 999,
  "White Fitted Double Bedsheet": 1199
});

export default function BedsheetFreeDeliverySummary({ stage = "basket" }) {
  const { cart } = useContext(CartContext);

  if (!Array.isArray(cart) || cart.length === 0) {
    return null;
  }

  let totalPence = 0;
  let valid = cart.length <= 2;
  const seen = new Set();

  for (const item of cart) {
    if (
      !item ||
      !Object.prototype.hasOwnProperty.call(DISPLAY_PRICES_PENCE, item.title) ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 || item.quantity > 20 ||
      item.previewOnly || item.source === "cj" ||
      seen.has(item.title)
    ) {
      valid = false;
      break;
    }
    seen.add(item.title);
    totalPence += DISPLAY_PRICES_PENCE[item.title] * item.quantity;
  }

  return (
    <section
      aria-label="Bedsheet delivery and total"
      style={{
        maxWidth: 900,
        margin: "18px auto",
        padding: 18,
        border: "1px solid #cbd5e1",
        borderRadius: 8,
        backgroundColor: "#f8fafc"
      }}
    >
      <h2 style={{ marginTop: 0 }}>
        {stage === "checkout" ? "Your order summary" : "Delivery and total"}
      </h2>
      <p><strong>Delivery:</strong> FREE — £0.00</p>
      {valid ? (
        <p>
          <strong>Estimated total including delivery: £{(totalPence / 100).toFixed(2)}</strong>
        </p>
      ) : (
        <p role="alert">Please review your basket before checkout.</p>
      )}
      <p style={{ marginBottom: 0, fontSize: 13, color: "#475569" }}>
        Free delivery currently applies to eligible Great Britain addresses.
        Northern Ireland, the Channel Islands and the Isle of Man are not yet
        supported at checkout. Your final payment amount is checked by Yearbe's server.
      </p>
    </section>
  );
}
