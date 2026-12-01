
import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import "./CJCatalogue.css";

// In production, /api/public/cj must be served by Yearbe's backend
// on the same origin, or a configured public API origin.
const BASE = (
  process.env.REACT_APP_PUBLIC_API_BASE_URL ||
  (process.env.NODE_ENV === "development" ? "http://localhost:3001" : "")
).replace(/\/+$/, "");
const API = `${BASE}/api/public/cj`;

export default function CJPublicCatalogue() {
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [categoryError, setCategoryError] = useState("");

  useEffect(() => {
    const controller = new AbortController();

    async function loadCategories() {
      try {
        const response = await fetch(`${API}/categories`, {
          signal: controller.signal
        });
        const data = await response.json();
        if (!response.ok || data.success !== true || !Array.isArray(data.categories)) {
          throw new Error(data.error || "Categories are unavailable.");
        }
        if (!controller.signal.aborted) setCategories(data.categories);
      } catch (err) {
        if (!controller.signal.aborted) setCategoryError(err.message);
      }
    }

    loadCategories();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    async function loadProducts() {
      setLoading(true);
      setError("");
      try {
        const params = new URLSearchParams({
          page: String(page),
          limit: "20",
          search,
          category
        });
        const response = await fetch(`${API}/products?${params}`, {
          signal: controller.signal
        });
        const data = await response.json();
        if (
          !response.ok || data.success !== true ||
          data.browseOnly !== true || data.paymentAllowed !== false ||
          !Array.isArray(data.products)
        ) {
          throw new Error(data.error || "Products are unavailable.");
        }
        if (!controller.signal.aborted) {
          setProducts(data.products);
          setTotal(data.total);
          setTotalPages(data.totalPages);
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err.message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }

    loadProducts();
    return () => controller.abort();
  }, [page, search, category]);

  function handleSearch(event) {
    event.preventDefault();
    setPage(1);
    setSearch(searchInput.trim());
  }

  function clearFilters() {
    setSearchInput("");
    setSearch("");
    setCategory("");
    setPage(1);
  }

  return (
    <main className="cj-catalogue">
      <h1>Shop Yearbe</h1>
      <p className="cj-subtitle">
        Explore fashion, home essentials and more from our growing catalogue.
      </p>
      <div className="cj-preview-notice" role="status">
        Coming soon — these products are for browsing only. Prices, delivery
        and purchasing will be available after launch.
      </div>

      <div className="cj-filter-bar">
        <form className="cj-search-form" onSubmit={handleSearch}>
          <input
            type="search"
            placeholder="Search products..."
            aria-label="Search CJ products"
            value={searchInput}
            maxLength={100}
            onChange={event => setSearchInput(event.target.value)}
          />
          <button type="submit">Search</button>
        </form>
        <select
          aria-label="Product category"
          value={category}
          onChange={event => {
            setCategory(event.target.value);
            setPage(1);
          }}
        >
          <option value="">All categories</option>
          {categories.map(item => (
            <option key={item.name} value={item.name}>
              {item.name} ({item.product_count})
            </option>
          ))}
        </select>
        <button type="button" className="cj-clear-filters" onClick={clearFilters}>
          Clear filters
        </button>
      </div>

      {categoryError && <p className="cj-error">{categoryError}</p>}
      {loading && <p className="cj-message">Loading products...</p>}
      {error && <p className="cj-error" role="alert">{error}</p>}

      {!loading && !error && (
        <>
          <p className="cj-product-count">{total} products found</p>
          <div className="cj-product-grid">
            {products.map(product => (
              <article key={product.id} className="cj-product-card">
                <Link className="cj-image-container" to={`/shop/${product.id}`}>
                  {product.image_url ? (
                    <img
                      src={product.image_url}
                      alt={product.name}
                      loading="lazy"
                      onError={event => {
                        event.currentTarget.style.display = "none";
                      }}
                    />
                  ) : (
                    <span>Image unavailable</span>
                  )}
                </Link>
                <div className="cj-product-info">
                  <p className="cj-category-label">{product.category_name}</p>
                  <h3>{product.name}</h3>
                  <p>{product.variant_count} options</p>
                  <Link className="cj-view-product" to={`/shop/${product.id}`}>
                    View product
                  </Link>
                </div>
              </article>
            ))}
          </div>
          {products.length === 0 && (
            <p className="cj-message">No products found. Try another search.</p>
          )}
          {totalPages > 1 && (
            <div className="cj-pagination">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => {
                  setPage(value => value - 1);
                  window.scrollTo(0, 0);
                }}
              >
                Previous
              </button>
              <span>Page {page} of {totalPages}</span>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => {
                  setPage(value => value + 1);
                  window.scrollTo(0, 0);
                }}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </main>
  );
}
