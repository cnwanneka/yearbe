
import React, { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import "./CJProductDetail.css";
import CJCheckoutReview from "./CJCheckoutReview";
import { addPublicCJBasketItem } from "./cjPublicBasketStore";

const BASE = (
  process.env.REACT_APP_PUBLIC_API_BASE_URL ||
  (process.env.NODE_ENV === "development" ? "http://localhost:3001" : "")
).replace(/\/+$/, "");
const API = `${BASE}/api/public/cj`;

const COUNTRIES = [
  ["GB", "United Kingdom"],
  ["US", "United States"],
  ["CA", "Canada"],
  ["AU", "Australia"],
  ["DE", "Germany"],
  ["FR", "France"],
  ["NG", "Nigeria"],
  ["IN", "India"],
  ["ZA", "South Africa"]
];

export default function CJPublicProductDetail() {
  const { id } = useParams();
  const [product, setProduct] = useState(null);
  const [variants, setVariants] = useState([]);
  const [selectedId, setSelectedId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [countrySelection, setCountrySelection] = useState("GB");
  const [otherCountry, setOtherCountry] = useState("");
  const [postcode, setPostcode] = useState("");
  const [quote, setQuote] = useState(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState("");
  const [basketMessage, setBasketMessage] = useState("");
  const quoteController = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setProduct(null);
    setVariants([]);
    setSelectedId("");

    async function loadProduct() {
      try {
        const response = await fetch(
          `${API}/products/${encodeURIComponent(id)}`,
          { signal: controller.signal }
        );
        const data = await response.json();
        if (
          !response.ok || data.success !== true ||
          data.browseOnly !== true || data.paymentAllowed !== false ||
          !data.product || !Array.isArray(data.variants)
        ) {
          throw new Error(data.error || "Product unavailable.");
        }
        if (!controller.signal.aborted) {
          setProduct(data.product);
          setVariants(data.variants);
          setSelectedId(data.variants.length ? String(data.variants[0].id) : "");
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err.message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }

    loadProduct();
    return () => controller.abort();
  }, [id]);

  // An estimate belongs ONLY to the exact options that were quoted.
  // Cancel outdated browser requests when the selection changes.
  useEffect(() => {
    if (quoteController.current) {
      quoteController.current.abort();
      quoteController.current = null;
    }
    setQuoteLoading(false);
    setQuote(null);
    setQuoteError("");
    setBasketMessage("");
  }, [id, selectedId, quantity, countrySelection, otherCountry, postcode]);

  useEffect(() => () => {
    if (quoteController.current) quoteController.current.abort();
  }, []);

  const selectedVariant = variants.find(
    variant => String(variant.id) === selectedId
  );
  const image = selectedVariant?.variant_image_url || product?.image_url;
  const destination = countrySelection === "OTHER"
    ? otherCountry.trim().toUpperCase()
    : countrySelection;

  async function calculateQuote(event) {
    event.preventDefault();
    if (
      !selectedVariant || quoteLoading ||
      !/^[A-Z]{2}$/.test(destination)
    ) {
      setQuoteError("Select a valid two-letter destination country code.");
      return;
    }

    const controller = new AbortController();
    quoteController.current = controller;
    setQuoteLoading(true);
    setQuote(null);
    setQuoteError("");

    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      const response = await fetch(`${API}/quote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          variantId: Number(selectedVariant.id),
          quantity,
          destination,
          postcode: postcode.trim()
        }),
        signal: controller.signal
      });
      const data = await response.json();

      if (!response.ok || data.success !== true) {
        throw new Error(data.error || "A quotation is not available.");
      }
      if (
        data.previewOnly !== true ||
        data.quoteStatus !== "provisional" ||
        data.paymentAllowed !== false ||
        data.readyForPayment !== false ||
        data.finalCustomerPayablePence !== null ||
        data.quantity !== quantity ||
        data.destination !== destination ||
        data.currency !== "GBP" ||
        !/^(0|[1-9]\d*)\.\d{2}$/.test(data.estimatedTotalGBP) ||
        Number(data.estimatedTotalGBP) <= 0 ||
        typeof data.shippingMethod !== "string" ||
        !data.shippingMethod.trim()
      ) {
        throw new Error("The quotation response was not valid.");
      }

      if (!controller.signal.aborted) setQuote(data);
    } catch (err) {
      if (quoteController.current === controller) {
        setQuoteError(
          controller.signal.aborted
            ? "The request was interrupted or timed out. Please try again."
            : err.message
        );
      }
    } finally {
      clearTimeout(timeout);
      if (quoteController.current === controller) {
        quoteController.current = null;
        setQuoteLoading(false);
      }
    }
  }

  function addToPreviewBasket() {
    if (!quote || !selectedVariant || !product) return;
    try {
      addPublicCJBasketItem({
        productId: Number(product.id),
        variantId: Number(selectedVariant.id),
        title: product.name,
        variantKey: selectedVariant.variant_key || "",
        imageUrl: image || "",
        quantity,
        destination,
        postcode: postcode.trim(),
        estimatedTotalGBP: quote.estimatedTotalGBP,
        shippingMethod: quote.shippingMethod,
        checkedAt: quote.checkedAt
      });
      setBasketMessage("Added to your preview basket. No order or payment has been made.");
    } catch (error) {
      setBasketMessage(error.message);
    }
  }

  if (loading) {
    return <p className="cj-detail-message">Loading product...</p>;
  }

  if (error || !product) {
    return (
      <main className="cj-detail-message">
        <p role="alert">{error || "Product not found."}</p>
        <Link to="/shop">Back to shop</Link>
      </main>
    );
  }

  return (
    <main className="cj-detail-page">
      <Link className="cj-back-link" to="/shop">← Back to shop</Link>
      <div className="cj-detail-grid">
        <div className="cj-detail-image">
          {image ? (
            <img
              key={image}
              src={image}
              alt={product.name}
              onError={event => {
                event.currentTarget.style.display = "none";
              }}
            />
          ) : (
            <p>Image unavailable</p>
          )}
        </div>

        <div className="cj-detail-information">
          <h1>{product.name}</h1>
          <p>{product.category_name}</p>
          <p className="cj-detail-preview" role="status">
            Browse-only preview. Provisional delivery estimates are available,
            but ordering and payment are not yet enabled.
          </p>

          <form onSubmit={calculateQuote}>
            <label htmlFor="public-cj-variant">Product option</label>
            <select
              id="public-cj-variant"
              value={selectedId}
              disabled={variants.length === 0}
              onChange={event => setSelectedId(event.target.value)}
            >
              {variants.length === 0 && (
                <option value="">No options available</option>
              )}
              {variants.map(variant => (
                <option key={variant.id} value={String(variant.id)}>
                  {variant.variant_key || `Option ${variant.id}`}
                </option>
              ))}
            </select>

            <label htmlFor="public-cj-quantity">Quantity</label>
            <select
              id="public-cj-quantity"
              value={quantity}
              onChange={event => setQuantity(Number(event.target.value))}
            >
              {Array.from({ length: 20 }, (_, index) => (
                <option key={index + 1} value={index + 1}>
                  {index + 1}
                </option>
              ))}
            </select>

            <label htmlFor="public-cj-country">Delivery country</label>
            <select
              id="public-cj-country"
              value={countrySelection}
              onChange={event => setCountrySelection(event.target.value)}
            >
              {COUNTRIES.map(([code, name]) => (
                <option key={code} value={code}>{name}</option>
              ))}
              <option value="OTHER">Another country</option>
            </select>

            {countrySelection === "OTHER" && (
              <>
                <label htmlFor="public-cj-other-country">
                  Two-letter country code (for example, JP)
                </label>
                <input
                  id="public-cj-other-country"
                  type="text"
                  maxLength={2}
                  value={otherCountry}
                  onChange={event => setOtherCountry(event.target.value.toUpperCase())}
                  style={{ width: "100%", padding: 12, boxSizing: "border-box" }}
                  required
                />
              </>
            )}

            <label htmlFor="public-cj-postcode">Postcode / ZIP (optional)</label>
            <input
              id="public-cj-postcode"
              type="text"
              maxLength={20}
              value={postcode}
              onChange={event => setPostcode(event.target.value)}
              style={{ width: "100%", padding: 12, boxSizing: "border-box" }}
              placeholder="Helps improve delivery estimates"
            />

            <button
              type="submit"
              className="cj-calculate-button"
              disabled={!selectedVariant || quoteLoading}
            >
              {quoteLoading ? "Calculating..." : "Estimate price & delivery"}
            </button>
          </form>

          {quoteError && (
            <p className="cj-quote-error" role="alert">{quoteError}</p>
          )}

          {quote && (
            <div className="cj-quote-result" role="status">
              <p className="cj-quote-note">Provisional total for {quote.quantity} item(s)</p>
              <p className="cj-quote-price">£{quote.estimatedTotalGBP}</p>
              <p>Includes estimated CJ freight; not the final checkout price.</p>
              <p><strong>Shipping method:</strong> {quote.shippingMethod}</p>
              <p>
                <strong>Estimated transit:</strong>{" "}
                {quote.transitTime || "Not specified by CJ"}
              </p>
              {quote.requiresProcurement && (
                <p>Factory procurement and processing can add extra time.</p>
              )}
              <p className="cj-quote-note">
                CJ support advises CJPacket Ordinary is generally DDP for
                Great Britain, meaning import VAT, duty and handling
                are typically covered within shipping when that route applies.
                Other routes may differ. Yearbe retail VAT and the final payable
                amount still require confirmation.
              </p>
              <p className="cj-quote-note">
                Checked: {new Date(quote.checkedAt).toLocaleString("en-GB")}
              </p>
            </div>
          )}

          {quote && (
            <div>
              <button
                type="button"
                className="cj-detail-buy"
                onClick={addToPreviewBasket}
              >
                Add to preview basket
              </button>
              {basketMessage && <p role="status">{basketMessage}</p>}
              <p><Link to="/shop/basket">View CJ preview basket</Link></p>
            </div>
          )}

          {quote && (
            <CJCheckoutReview
              key={`${selectedId}-${quantity}-${destination}-${postcode}`}
              quote={quote}
              variantId={selectedVariant?.id}
              quantity={quantity}
              destination={destination}
              postcode={postcode}
            />
          )}

          <button type="button" className="cj-detail-buy" disabled>
            Purchasing not yet available
          </button>
          <p><Link to="/">See our available bedsheets</Link></p>
        </div>
      </div>
    </main>
  );
}
