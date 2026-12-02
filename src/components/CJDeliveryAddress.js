
import React, { useEffect, useRef, useState } from "react";

const BASE = (
  process.env.REACT_APP_PUBLIC_API_BASE_URL ||
  (process.env.NODE_ENV === "development" ? "http://localhost:3001" : "")
).replace(/\/+$/, "");
const ADDRESS_API = `${BASE}/api/public/cj/fulfilment/address`;

const emptyAddress = () => ({
  recipientName: "",
  email: "",
  phone: "",
  addressLine1: "",
  addressLine2: "",
  city: "",
  province: ""
});

export default function CJDeliveryAddress({ review, plan, destination, postcode }) {
  const [fields, setFields] = useState(emptyAddress);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null);
  const [error, setError] = useState("");
  const controllerRef = useRef(null);
  const expired = new Date(review.expiresAt).getTime() <= Date.now();

  useEffect(() => () => {
    if (controllerRef.current) controllerRef.current.abort();
  }, []);

  const countryName = (() => {
    try {
      return new Intl.DisplayNames(["en-GB"], { type: "region" }).of(destination);
    } catch (_) {
      return destination;
    }
  })();

  function update(name) {
    return event => setFields(current => ({
      ...current, [name]: event.target.value
    }));
  }

  async function saveAddress(event) {
    event.preventDefault();
    if (saving || saved || expired) return;

    const controller = new AbortController();
    controllerRef.current = controller;
    setSaving(true);
    setError("");
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch(ADDRESS_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          checkoutId: review.checkoutId,
          checkoutToken: review.checkoutToken,
          destination,
          postcode,
          address: fields
        })
      });
      const data = await response.json();
      if (!response.ok || data.success !== true) {
        throw new Error(data.error || "Unable to save delivery details.");
      }
      if (
        data.checkoutId !== review.checkoutId ||
        data.orderNumber !== plan.orderNumber ||
        data.destination !== destination ||
        data.addressSaved !== true ||
        data.addressStatus !== "collected_unverified" ||
        data.paymentAllowed !== false ||
        data.dispatchAllowed !== false ||
        data.supplierOrderCreated !== false ||
        data.stripePaymentIntentCreated !== false
      ) {
        throw new Error("Invalid delivery-address confirmation.");
      }
      if (!controller.signal.aborted) {
        setSaved(data);
        // Avoid keeping contact data unnecessarily in browser state.
        setFields(emptyAddress());
      }
    } catch (err) {
      if (controllerRef.current === controller) {
        setError(controller.signal.aborted
          ? "Saving was interrupted or timed out. Please try again."
          : err.message);
      }
    } finally {
      clearTimeout(timeout);
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setSaving(false);
      }
    }
  }

  const fieldStyle = {
    width: "100%", padding: 10, marginTop: 5,
    marginBottom: 12, boxSizing: "border-box"
  };

  return (
    <section aria-label="CJ delivery address" className="cj-quote-container">
      <h2>Customer delivery details</h2>
      <p className="cj-quote-note">
        Save delivery details securely against your existing Yearbe supplier-order
        plan. This does not place an order or collect payment.
      </p>

      {saved ? (
        <div className="cj-quote-result" role="status">
          <h3>Delivery details saved</h3>
          <p><strong>Supplier reference:</strong> {saved.orderNumber}</p>
          <p><strong>Country:</strong> {countryName} ({destination})</p>
          <p><strong>Address status:</strong> Collected, not yet verified for delivery</p>
          {saved.reused && <p>An existing identical address was reused.</p>}
          <p className="cj-quote-note">
            Contact details are encrypted in Yearbe's database and are not
            sent to CJ. Payment and fulfilment remain disabled.
          </p>
        </div>
      ) : (
        <form onSubmit={saveAddress}>
          <label htmlFor="cj-delivery-name">Recipient full name</label>
          <input
            id="cj-delivery-name" type="text" autoComplete="name"
            maxLength={50} required minLength={2} style={fieldStyle}
            value={fields.recipientName} onChange={update("recipientName")}
          />

          <label htmlFor="cj-delivery-email">Email address</label>
          <input
            id="cj-delivery-email" type="email" autoComplete="email"
            maxLength={50} required style={fieldStyle}
            value={fields.email} onChange={update("email")}
          />

          <label htmlFor="cj-delivery-phone">Telephone number (include country code where needed)</label>
          <input
            id="cj-delivery-phone" type="tel" autoComplete="tel"
            maxLength={20} required style={fieldStyle}
            value={fields.phone} onChange={update("phone")}
          />

          <label htmlFor="cj-delivery-line1">Address line 1 / street and house number</label>
          <input
            id="cj-delivery-line1" type="text" autoComplete="address-line1"
            maxLength={200} required style={fieldStyle}
            value={fields.addressLine1} onChange={update("addressLine1")}
          />

          <label htmlFor="cj-delivery-line2">Address line 2 (optional)</label>
          <input
            id="cj-delivery-line2" type="text" autoComplete="address-line2"
            maxLength={200} style={fieldStyle}
            value={fields.addressLine2} onChange={update("addressLine2")}
          />

          <label htmlFor="cj-delivery-city">Town / city</label>
          <input
            id="cj-delivery-city" type="text" autoComplete="address-level2"
            maxLength={50} minLength={2} required style={fieldStyle}
            value={fields.city} onChange={update("city")}
          />

          <label htmlFor="cj-delivery-province">County / state / province</label>
          <input
            id="cj-delivery-province" type="text" autoComplete="address-level1"
            maxLength={50} minLength={2} required style={fieldStyle}
            value={fields.province} onChange={update("province")}
          />

          <label htmlFor="cj-delivery-country">Country (from your quote)</label>
          <input
            id="cj-delivery-country" type="text" readOnly
            value={`${countryName} (${destination})`} style={fieldStyle}
          />

          <label htmlFor="cj-delivery-postcode">Postcode / ZIP (from your quote)</label>
          <input
            id="cj-delivery-postcode" type="text" readOnly
            value={postcode || "Not supplied in the quote"} style={fieldStyle}
          />
          <p className="cj-quote-note">
            To change country or postcode, start a fresh quotation above.
            We cannot confirm address deliverability until the final order review.
          </p>

          <button className="cj-calculate-button" type="submit"
            disabled={saving || expired}>
            {saving ? "Saving delivery details..." : "Save delivery address (no order)"}
          </button>
          {expired && (
            <p role="alert">This checkout review has expired. Prepare a new review first.</p>
          )}
          {error && <p role="alert" className="cj-quote-error">{error}</p>}
        </form>
      )}

      <p className="cj-quote-note">
        This is a local checkout preview. Use fictional customer details while
        testing. Saved information is encrypted, but automatic expiry deletion
        and a production privacy/retention policy must be configured before launch.
      </p>
    </section>
  );
}
