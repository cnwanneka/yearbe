import React, { useRef, useState } from "react";
import {
  Elements, CardElement, useElements, useStripe
} from "@stripe/react-stripe-js";
import { loadStripe } from "@stripe/stripe-js";

const PK = process.env.REACT_APP_STRIPE_KEY || "";
// Never use a live Stripe publishable key, even by accident.
const stripePromise = PK.startsWith("pk_test_") ? loadStripe(PK) : null;
const API = "http://localhost:3001/api/cj/stripe-sandbox";

async function readSandboxResponse(response) {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error(
      "The local Stripe sandbox API returned a web page instead of JSON (HTTP " +
      response.status + "). Restart the Yearbe Node backend on port 3001 " +
      "and check http://localhost:3001/api/cj/stripe-sandbox/health."
    );
  }
  try {
    return await response.json();
  } catch {
    throw new Error(
      "The Stripe sandbox API returned invalid JSON. Check the Node server terminal."
    );
  }
}

function SandboxCard({ items = [], destination = "GB", postcode = "", diagnostic = false }) {
  const stripe = useStripe();
  const elements = useElements();
  const busyRef = useRef(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);

  async function handleTest(event) {
    event.preventDefault();
    if (!stripe || !elements || busyRef.current || result) return;

    const card = elements.getElement(CardElement);
    if (!card) return;
    busyRef.current = true;
    setWorking(true);
    setError("");

    try {
      const checkoutId = crypto.randomUUID();
      const response = await fetch(API + (diagnostic ? "/connection-test/prepare" : "/prepare"), {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(diagnostic ? { checkoutId } : {
          checkoutId,
          destination,
          postcode: postcode.trim(),
          items: items.map(item => ({
            variantId: item.variantId,
            quantity: item.quantity,
            shippingMethod: item.shippingMethod
          }))
        })
      });
      const data = await readSandboxResponse(response);
      if (!response.ok || data.success !== true) {
        throw new Error(data.error || "Sandbox preparation unavailable.");
      }
      if (
        data.sandboxOnly !== true || data.livemode !== false ||
        data.paymentAllowed !== false || data.supplierOrderCreated !== false ||
        data.captureMethod !== "manual" ||
        data.combinedFreightVerified !== false ||
        data.finalRetailTaxVerified !== false ||
        data.currency !== "GBP" || data.checkoutId !== checkoutId ||
        !Number.isSafeInteger(data.amountPence) || data.amountPence < 1 ||
        (diagnostic && (data.amountPence !== 100 || data.estimatedTotalGBP !== "1.00")) ||
        typeof data.clientSecret !== "string" || !data.clientSecret.startsWith("pi_") ||
        typeof data.intentId !== "string" || !data.intentId.startsWith("pi_")
      ) {
        throw new Error("Unexpected Stripe sandbox response.");
      }

      // Only a Stripe TEST card. Capture is disabled on the server.
      const confirmation = await stripe.confirmCardPayment(data.clientSecret, {
        payment_method: { card }
      });

      if (confirmation.error) {
        throw new Error(confirmation.error.message || "Test authorisation declined.");
      }

      const statusResponse = await fetch(API + "/status", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({intentId: data.intentId, checkoutId})
      });
      const verified = await readSandboxResponse(statusResponse);

      if (!statusResponse.ok || verified.success !== true ||
          verified.sandboxOnly !== true || verified.captured !== false ||
          verified.supplierOrderCreated !== false ||
          verified.paymentAllowed !== false) {
        throw new Error("Unable to verify the Stripe TEST authorisation.");
      }
      if (verified.authorised !== true ||
          verified.status !== "cancelled_after_test_authorisation") {
        throw new Error("The test authorisation has not been verified and cancelled.");
      }

      setResult({ amount: data.estimatedTotalGBP, intentId: data.intentId });
    } catch (err) {
      setError(err.message || "Stripe sandbox request failed.");
    } finally {
      busyRef.current = false;
      setWorking(false);
    }
  }

  return (
    <section style={{ border: "1px solid #bbb", padding: 18, marginTop: 24 }}>
      <h2>{diagnostic ? "Stripe £1.00 connection test" : "Stripe test-card authorisation (local development only)"}</h2>
      <p>
        {diagnostic
          ? "This fixed £1.00 Stripe TEST authorisation does not require CJ inventory, prices or shipping. The server cancels it after verification. It is not a purchase."
          : "This simulates authorising a card against a fresh server-calculated CJ estimate. It is not a final customer price. No money is captured, no order is placed with CJ and the basket is not cleared."}
      </p>
      <p>Stripe test card: 4242 4242 4242 4242; use any future expiry and any CVC.</p>
      {result ? (
        <div role="status">
          <strong>Test authorisation verified for £{result.amount}.</strong>
          <p>No capture or supplier order. Reference: {result.intentId}</p>
        </div>
      ) : (
        <form onSubmit={handleTest}>
          <div style={{ border: "1px solid #aaa", padding: 12, marginBottom: 12 }}>
            <CardElement options={{ hidePostalCode: true }} />
          </div>
          <button type="submit" disabled={!stripe || working}>
            {working ? "Running Stripe TEST..." : diagnostic
              ? "Run £1.00 connection test (no capture)"
              : "Authorise test card (no capture)"}
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export default function CJStripeSandboxCheckout(props) {
  if (process.env.NODE_ENV !== "development") return null;
  if (!stripePromise) {
    return <p role="status">
      Stripe test key is unavailable. Configure REACT_APP_STRIPE_KEY
      with a pk_test_ key and restart the development server.
    </p>;
  }
  return (
    <Elements stripe={stripePromise}>
      <SandboxCard {...props} />
    </Elements>
  );
}
