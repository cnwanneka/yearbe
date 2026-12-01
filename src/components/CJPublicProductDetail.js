
import React, { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import "./CJProductDetail.css";

const BASE = (
  process.env.REACT_APP_PUBLIC_API_BASE_URL ||
  (process.env.NODE_ENV === "development" ? "http://localhost:3001" : "")
).replace(/\/+$/, "");
const API = `${BASE}/api/public/cj`;

export default function CJPublicProductDetail() {
  const { id } = useParams();
  const [product, setProduct] = useState(null);
  const [variants, setVariants] = useState([]);
  const [selectedId, setSelectedId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setProduct(null);
    setVariants([]);
    setSelectedId("");

    async function loadProduct() {
      try {
        const response = await fetch(`${API}/products/${encodeURIComponent(id)}`, {
          signal: controller.signal
        });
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

  const selectedVariant = variants.find(
    variant => String(variant.id) === selectedId
  );
  const image = selectedVariant?.variant_image_url || product?.image_url;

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
            Coming soon — this product cannot be ordered yet. Prices,
            shipping and availability will be confirmed at launch.
          </p>
          {variants.length > 0 && (
            <>
              <label htmlFor="public-cj-variant">View product option</label>
              <select
                id="public-cj-variant"
                value={selectedId}
                onChange={event => setSelectedId(event.target.value)}
              >
                {variants.map(variant => (
                  <option key={variant.id} value={String(variant.id)}>
                    {variant.variant_key || `Option ${variant.id}`}
                  </option>
                ))}
              </select>
            </>
          )}
          <button type="button" className="cj-detail-buy" disabled>
            Not yet available to purchase
          </button>
          <p><Link to="/">See our available bedsheets</Link></p>
        </div>
      </div>
    </main>
  );
}
