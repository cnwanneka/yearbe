
// Yearbe permanent supplier-evidence library — development only.
// Information is reusable across matching checkouts but NEVER verified.
import React, { useEffect, useMemo, useState } from "react";

const ENDPOINT = "http://localhost:3001/api/cj/product-evidence";
const TYPES = [
  ["goods_value_breakdown", "Goods-only value breakdown"],
  ["consignment_grouping", "Consignment grouping"],
  ["dispatch_country", "Dispatch country"],
  ["warehouse_allocation", "Warehouse allocation"],
  ["customs_origin", "Customs country of origin"],
  ["hs_code", "HS / commodity code"],
  ["importer_of_record", "Importer of record"],
  ["delivery_terms", "DDP / DAP delivery terms"],
  ["border_charges_payer", "Who pays border charges"],
  ["carrier_fees", "Carrier and handling fees"]
];
const SOURCES = [
  ["cj_supplier_message", "CJ supplier message"],
  ["cj_product_listing", "CJ product listing"],
  ["carrier_document", "Carrier document reference"],
  ["customs_broker_document", "Customs broker document reference"],
  ["operator_note", "Operator note"]
];
const SCOPES = [
  ["shipping_service", "UK shipping method (general guidance)"],
  ["variant", "Exact CJ product variant"],
  ["product", "CJ product (all its variants; general)"]
];
const emptyForm = {
  scopeType: "shipping_service",
  variantId: "",
  shippingMethod: "",
  evidenceType: "delivery_terms",
  evidenceValue: "",
  sourceKind: "cj_supplier_message",
  sourceReference: "",
  sourceDate: "",
  note: ""
};

async function post(action, body, signal) {
  const response = await fetch(`${ENDPOINT}/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    body: JSON.stringify(body),
    signal
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.success !== true) {
    throw new Error(data?.error || `Evidence request failed (${response.status})`);
  }
  return data;
}

function guarded(data, mode, checkoutId, checkoutRevision) {
  return data && data.mode === mode &&
    data.checkoutId === checkoutId &&
    data.checkoutRevision === checkoutRevision &&
    data.verificationStatus === "unverified" &&
    data.persistent === true &&
    data.previewOnly === true &&
    data.paymentAllowed === false &&
    data.readyForPayment === false &&
    data.importShippingVerified === false &&
    data.finalRetailTaxVerified === false &&
    data.approvedForPayment === false &&
    data.inventoryReserved === false &&
    data.stripePaymentIntentCreated === false &&
    data.supplierOrderCreated === false;
}

function labelFor(items, value) {
  return items.find(item => item[0] === value)?.[1] || value;
}

export default function CJProductEvidenceLibrary({
  checkoutId,
  checkoutRevision,
  checkoutToken,
  enabled
}) {
  const [library, setLibrary] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [reload, setReload] = useState(0);
  const [filter, setFilter] = useState("all");

  const access = {
    checkoutId,
    checkoutToken,
    checkoutRevision
  };

  useEffect(() => {
    if (!enabled || !checkoutId || !checkoutToken || !checkoutRevision) {
      setLibrary(null);
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    const timeout = setTimeout(() => controller.abort(), 15000);
    setBusy("load");
    setError("");
    (async () => {
      try {
        const data = await post("list", {
          checkoutId, checkoutToken, checkoutRevision
        }, controller.signal);
        if (!guarded(data, "cj_product_evidence_library_list",
          checkoutId, checkoutRevision) || data.readOnly !== true ||
          !Array.isArray(data.records) || !data.context ||
          !Array.isArray(data.context.variants) ||
          !Array.isArray(data.context.shippingMethods) ||
          !Number.isSafeInteger(data.shownCount) ||
          data.shownCount !== data.records.length ||
          typeof data.truncated !== "boolean" ||
          !data.records.every(row => row.verificationStatus === "unverified")) {
          throw new Error("Invalid permanent evidence-library response");
        }
        if (active) setLibrary(data);
      } catch (err) {
        if (active) {
          setLibrary(null);
          setError(err.name === "AbortError"
            ? "Evidence library request timed out" : err.message);
        }
      } finally {
        clearTimeout(timeout);
        if (active) setBusy("");
      }
    })();
    return () => { active = false; clearTimeout(timeout); controller.abort(); };
  }, [checkoutId, checkoutRevision, checkoutToken, enabled, reload]);

  const records = useMemo(() =>
    (library?.records || []).filter(record =>
      filter === "all" || record.evidenceType === filter
    ), [library, filter]);

  function update(field, value) {
    setForm(previous => ({ ...previous, [field]: value }));
  }

  async function save(event) {
    event.preventDefault();
    if (!enabled || busy || !library) return;
    setBusy("save");
    setError("");
    setMessage("");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const payload = {
        ...access,
        scopeType: form.scopeType,
        evidenceType: form.evidenceType,
        evidenceValue: form.evidenceValue.trim(),
        sourceKind: form.sourceKind,
        sourceReference: form.sourceReference.trim(),
        sourceDate: form.sourceDate || null,
        note: form.note.trim(),
        ...(form.scopeType === "shipping_service"
          ? { shippingMethod: form.shippingMethod }
          : { variantId: Number(form.variantId) })
      };
      const data = await post("add", payload, controller.signal);
      if (!guarded(data, "cj_product_evidence_library_recorded",
        checkoutId, checkoutRevision) ||
        data.record?.verificationStatus !== "unverified") {
        throw new Error("Unsafe evidence save response");
      }
      setForm(previous => ({ ...previous,
        evidenceValue: "", sourceReference: "", sourceDate: "", note: ""
      }));
      setMessage("Saved permanently as UNVERIFIED. Reloading matching records.");
      setReload(n => n + 1);
    } catch (err) {
      setError(err.name === "AbortError"
        ? "Save timed out; refresh before attempting again" : err.message);
    } finally {
      clearTimeout(timeout);
      setBusy("");
    }
  }

  if (process.env.NODE_ENV !== "development") return null;

  return (
    <section style={{ marginTop: 24, padding: 16,
      border: "2px solid #8aa9bc", borderRadius: 8 }}>
      <h4>Permanent CJ Product Evidence Library</h4>
      <p>
        Records survive checkout expiry and reappear for matching CJ products,
        variants or UK shipping services. They are supplier/operator reports,
        <strong> not verified customs, VAT or payment clearance.</strong>
      </p>
      {!enabled ? (
        <p>Validate a fresh preview checkout to access this library.</p>
      ) : (
        <>
          <button type="button" disabled={Boolean(busy)}
            onClick={() => setReload(n => n + 1)}>
            {busy === "load" ? "Loading..." : "Refresh Permanent Library"}
          </button>
          {error && <p role="alert" style={{ color: "#b00020" }}>{error}</p>}
          {message && <p role="status">{message}</p>}
          {!library ? (
            <p>{busy === "load" ? "Loading library..." : "No library data available."}</p>
          ) : (
            <>
              <p>
                <strong>Matching entries:</strong> {library.shownCount}
                {library.truncated ? " (first 200 shown)" : ""}. All unverified.
                <br />
                <strong>Destination:</strong> {library.context.destinationCountry}.
                Records are matched to the current basket; other products are not shown.
              </p>
              <form onSubmit={save} style={{ display: "grid", gap: 10,
                maxWidth: 670, marginBottom: 20 }}>
                <h5>Record reusable supplier evidence</h5>
                <label>Applies to
                  <select value={form.scopeType} disabled={Boolean(busy)}
                    onChange={e => update("scopeType", e.target.value)}
                    style={{ display: "block", width: "100%" }}>
                    {SCOPES.map(([value, text]) => (
                      <option key={value} value={value}>{text}</option>
                    ))}
                  </select>
                </label>
                {form.scopeType === "shipping_service" ? (
                  <label>Shipping method in current basket
                    <select required value={form.shippingMethod}
                      disabled={Boolean(busy)}
                      onChange={e => update("shippingMethod", e.target.value)}
                      style={{ display: "block", width: "100%" }}>
                      <option value="">Choose shipping method</option>
                      {library.context.shippingMethods.map(method => (
                        <option key={method} value={method}>{method}</option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label>Select variant (product scope uses its parent product)
                    <select required value={form.variantId} disabled={Boolean(busy)}
                      onChange={e => update("variantId", e.target.value)}
                      style={{ display: "block", width: "100%" }}>
                      <option value="">Choose variant</option>
                      {library.context.variants.map(item => (
                        <option key={item.variantId} value={item.variantId}>
                          {item.productName} — SKU {item.sku} — variant {item.variantId}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label>Evidence type
                  <select value={form.evidenceType} disabled={Boolean(busy)}
                    onChange={e => update("evidenceType", e.target.value)}
                    style={{ display: "block", width: "100%" }}>
                    {TYPES.map(([value, text]) => (
                      <option key={value} value={value}>{text}</option>
                    ))}
                  </select>
                </label>
                <label>Source
                  <select value={form.sourceKind} disabled={Boolean(busy)}
                    onChange={e => update("sourceKind", e.target.value)}
                    style={{ display: "block", width: "100%" }}>
                    {SOURCES.map(([value, text]) => (
                      <option key={value} value={value}>{text}</option>
                    ))}
                  </select>
                </label>
                <label>Reported statement (max 400 characters)
                  <textarea required maxLength={400} rows={3}
                    value={form.evidenceValue} disabled={Boolean(busy)}
                    onChange={e => update("evidenceValue", e.target.value)}
                    style={{ display: "block", width: "100%" }} />
                </label>
                <label>Ticket/email/document reference (max 300)
                  <input required maxLength={300} type="text"
                    value={form.sourceReference} disabled={Boolean(busy)}
                    onChange={e => update("sourceReference", e.target.value)}
                    style={{ display: "block", width: "100%" }} />
                </label>
                <label>Source date (optional)
                  <input type="date" value={form.sourceDate} disabled={Boolean(busy)}
                    onChange={e => update("sourceDate", e.target.value)} />
                </label>
                <label>Notes / limits of applicability (max 500)
                  <textarea rows={2} maxLength={500} value={form.note}
                    disabled={Boolean(busy)}
                    onChange={e => update("note", e.target.value)}
                    style={{ display: "block", width: "100%" }} />
                </label>
                <button type="submit" disabled={Boolean(busy) ||
                  !form.evidenceValue.trim() || !form.sourceReference.trim() ||
                  (form.scopeType === "shipping_service"
                    ? !form.shippingMethod : !form.variantId)}>
                  {busy === "save" ? "Saving..." : "Save as Unverified Evidence"}
                </button>
              </form>

              <h5>Reusable entries for this basket</h5>
              <label>Filter by type{" "}
                <select value={filter} onChange={e => setFilter(e.target.value)}>
                  <option value="all">All types</option>
                  {TYPES.map(([value, text]) => (
                    <option key={value} value={value}>{text}</option>
                  ))}
                </select>
              </label>
              {records.length === 0 ? (
                <p>No permanent evidence records match this basket/filter.</p>
              ) : (
                <ul>
                  {records.map(record => (
                    <li key={record.id} style={{ marginBottom: 16 }}>
                      <strong>{labelFor(TYPES, record.evidenceType)}</strong>
                      {" — "}{record.scopeType === "shipping_service"
                        ? `Shipping method ${record.shippingMethod}`
                        : record.scopeType === "variant"
                          ? `Variant ${record.variantId} (${record.variantSku || "SKU unknown"})`
                          : `Product ${record.productId} (${record.productName || "name unavailable"})`}
                      <div>{record.evidenceValue}</div>
                      <div>Source: {labelFor(SOURCES, record.sourceKind)};
                        reference: {record.sourceReference}</div>
                      {record.sourceDate && <div>Source date: {record.sourceDate}</div>}
                      {record.note && <div>Note: {record.note}</div>}
                      <small>Recorded {new Date(record.recordedAt)
                        .toLocaleString("en-GB")}; <strong>UNVERIFIED</strong></small>
                    </li>
                  ))}
                </ul>
              )}
              <p><strong>UK taxes, customs and payment approvals remain unverified.</strong></p>
              <p>
                This library does not migrate earlier checkout-only notes or
                automatically alter the existing import assessment and payment guards.
              </p>
            </>
          )}
        </>
      )}
    </section>
  );
}
