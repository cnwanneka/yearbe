
// Yearbe CJ import evidence review — read-only, development-only.
// Displays authenticated evidence without assigning verification or payment approval.
import React, { useEffect, useMemo, useState } from "react";

const API_URL = "http://localhost:3001/api/cj/checkout/import-evidence/list";

const REQUIREMENTS = [
  {
    key: "goods_value_breakdown",
    label: "Goods-only selling value",
    ask: "Obtain an itemised selling-value and delivery breakdown for each consignment."
  },
  {
    key: "consignment_grouping",
    label: "Parcels and consignment grouping",
    ask: "Ask which items will be packed and dispatched together."
  },
  {
    key: "dispatch_country",
    label: "Physical dispatch country",
    ask: "Obtain the actual dispatch country for the allocated shipment."
  },
  {
    key: "warehouse_allocation",
    label: "Fulfilment warehouse",
    ask: "Request a confirmed warehouse allocation and current stock evidence."
  },
  {
    key: "customs_origin",
    label: "Country of customs origin",
    ask: "Request the supplier's written country-of-origin declaration."
  },
  {
    key: "hs_code",
    label: "HS / commodity code",
    ask: "Request the product's HS code and supporting classification basis."
  },
  {
    key: "importer_of_record",
    label: "Legal importer of record",
    ask: "Ask CJ or the carrier to identify the legal importer of record in writing."
  },
  {
    key: "delivery_terms",
    label: "DDP / DAP delivery terms",
    ask: "Request written terms for the exact shipping service and destination."
  },
  {
    key: "border_charges_payer",
    label: "Who pays border charges",
    ask: "Confirm liability for import VAT, duty, clearance and handling fees."
  },
  {
    key: "carrier_fees",
    label: "Carrier and handling charges",
    ask: "Request the carrier's actual clearance and handling-fee terms."
  }
];

const SOURCE_LABELS = {
  cj_supplier_message: "CJ supplier message",
  cj_product_listing: "CJ product listing",
  carrier_document: "Carrier document reference",
  customs_broker_document: "Customs broker document reference",
  operator_note: "Operator note"
};

function sourceAssessment(records) {
  if (!records.length) {
    return "Not recorded";
  }

  if (records.every(record => record.sourceKind === "operator_note")) {
    return "Operator notes only — supplier confirmation required";
  }

  if (
    records.some(record =>
      record.sourceKind === "carrier_document" ||
      record.sourceKind === "customs_broker_document"
    )
  ) {
    return "Carrier/broker-referenced — unverified";
  }

  return "Supplier-reported — unverified";
}

function validResponse(data, checkoutId, checkoutRevision) {
  return (
    data?.success === true &&
    data.mode === "cj_import_evidence_list" &&
    data.checkoutId === checkoutId &&
    data.checkoutRevision === checkoutRevision &&
    data.evidenceVerificationStatus === "unverified" &&
    data.readOnly === true &&
    data.previewOnly === true &&
    data.paymentAllowed === false &&
    data.readyForPayment === false &&
    data.importShippingVerified === false &&
    data.approvedForPayment === false &&
    data.stripePaymentIntentCreated === false &&
    data.supplierOrderCreated === false &&
    Number.isSafeInteger(data.evidenceCount) &&
    Array.isArray(data.records) &&
    data.evidenceCount === data.records.length &&
    data.records.length <= 50 &&
    data.records.every(record =>
      typeof record.id === "string" &&
      REQUIREMENTS.some(
        requirement => requirement.key === record.evidenceType
      ) &&
      record.verificationStatus === "unverified" &&
      typeof record.evidenceValue === "string" &&
      typeof record.sourceReference === "string" &&
      typeof record.sourceKind === "string" &&
      Object.prototype.hasOwnProperty.call(
        SOURCE_LABELS,
        record.sourceKind
      ) &&
      (
        record.variantId == null ||
        Number.isSafeInteger(record.variantId)
      ) &&
      Number.isFinite(Date.parse(record.recordedAt))
    )
  );
}

export default function CJImportEvidenceReview({
  checkoutId,
  checkoutRevision,
  checkoutToken,
  enabled,
  refreshSignal
}) {
  const [records, setRecords] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refreshNumber, setRefreshNumber] = useState(0);

  const [typeFilter, setTypeFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [loadedAt, setLoadedAt] = useState(null);

  // Different checkout credentials must not reuse old evidence.
  useEffect(() => {
    setRecords(null);
    setError("");
    setLoadedAt(null);
  }, [
    checkoutId,
    checkoutRevision,
    checkoutToken,
    enabled
  ]);

  useEffect(() => {
    if (
      !enabled ||
      !checkoutId ||
      !checkoutToken ||
      !checkoutRevision
    ) {
      return undefined;
    }

    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
      setRecords(null);
      setError("Evidence review timed out. Please refresh.");
      setBusy(false);
    }, 15000);

    setBusy(true);
    setError("");

    (async () => {
      try {
        const response = await fetch(API_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          cache: "no-store",
          body: JSON.stringify({
            checkoutId,
            checkoutToken,
            checkoutRevision
          }),
          signal: controller.signal
        });

        const data = await response.json().catch(() => null);

        if (!response.ok) {
          throw new Error(
            data?.error ||
            `Evidence review unavailable (HTTP ${response.status})`
          );
        }

        if (!validResponse(data, checkoutId, checkoutRevision)) {
          throw new Error(
            "Unexpected or unsafe evidence-review response"
          );
        }

        if (!controller.signal.aborted) {
          setRecords(data.records);
          setLoadedAt(new Date().toISOString());
        }
      } catch (requestError) {
        if (!controller.signal.aborted) {
          setRecords(null);
          setError(
            requestError.message || "Unable to load evidence"
          );
        }
      } finally {
        clearTimeout(timeout);

        if (!controller.signal.aborted) {
          setBusy(false);
        }
      }
    })();

    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [
    checkoutId,
    checkoutRevision,
    checkoutToken,
    enabled,
    refreshNumber,
    refreshSignal
  ]);

  const summary = useMemo(() => {
    const byType = Object.fromEntries(
      REQUIREMENTS.map(item => [item.key, []])
    );

    for (const record of records || []) {
      byType[record.evidenceType].push(record);
    }

    return byType;
  }, [records]);

  const shown = useMemo(
    () => (records || []).filter(record => {
      if (
        typeFilter !== "all" &&
        record.evidenceType !== typeFilter
      ) {
        return false;
      }

      if (
        sourceFilter !== "all" &&
        record.sourceKind !== sourceFilter
      ) {
        return false;
      }

      const needle = search.trim().toLowerCase();

      if (!needle) {
        return true;
      }

      return [
        record.evidenceValue,
        record.evidenceType,
        record.sourceReference,
        record.note || ""
      ].some(value =>
        String(value).toLowerCase().includes(needle)
      );
    }),
    [records, typeFilter, sourceFilter, search]
  );

  if (!enabled) {
    return (
      <p>
        Revalidate the checkout to review this
        revision's evidence.
      </p>
    );
  }

  const recordedTypes = REQUIREMENTS.filter(
    item => summary[item.key].length
  ).length;

  const operatorOnlyTypes = REQUIREMENTS.filter(
    item =>
      summary[item.key].length &&
      summary[item.key].every(
        record => record.sourceKind === "operator_note"
      )
  ).length;

  return (
    <section
      style={{
        marginTop: 24,
        padding: 16,
        border: "1px solid #8aa9bc",
        borderRadius: 6
      }}
    >
      <h4>CJ Supplier Evidence Review — Read Only</h4>

      <p>
        Review the sources recorded for the current
        checkout revision. A recorded statement,
        carrier reference, or supplier email is{" "}
        <strong>not</strong> legal, customs,
        inventory or VAT verification.
        All requirements below remain unapproved.
      </p>

      <button
        type="button"
        disabled={busy}
        onClick={() => setRefreshNumber(n => n + 1)}
      >
        {busy
          ? "Refreshing evidence..."
          : "Refresh Evidence Review"}
      </button>

      {error && (
        <p
          role="alert"
          style={{ color: "#b00020" }}
        >
          {error}
        </p>
      )}

      {records === null ? (
        <p role="status">
          {busy
            ? "Loading recorded evidence..."
            : "Evidence could not be loaded."}
        </p>
      ) : (
        <>
          <p role="status">
            <strong>Recorded entries:</strong>{" "}
            {records.length} (all unverified).{" "}

            <strong>Types with records:</strong>{" "}
            {recordedTypes} of {REQUIREMENTS.length}.{" "}

            <strong>
              Types with operator notes only:
            </strong>{" "}
            {operatorOnlyTypes}.
          </p>

          {loadedAt && (
            <p style={{ fontSize: 13 }}>
              Last refreshed:{" "}
              {new Date(loadedAt).toLocaleString("en-GB")}
            </p>
          )}

          <p>
            <strong>Review status:</strong>{" "}
            Evidence incomplete / not independently verified.
            Missing records do not prove a requirement is
            inapplicable; having a record does not prove
            it is met.
          </p>

          <div style={{ overflowX: "auto" }}>
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                textAlign: "left"
              }}
            >
              <thead>
                <tr>
                  <th scope="col">Requirement</th>
                  <th scope="col">Recorded sources</th>
                  <th scope="col">Review classification</th>
                </tr>
              </thead>

              <tbody>
                {REQUIREMENTS.map(item => (
                  <tr key={item.key}>
                    <th
                      scope="row"
                      style={{
                        borderTop: "1px solid #ddd",
                        padding: 8
                      }}
                    >
                      {item.label}
                    </th>

                    <td
                      style={{
                        borderTop: "1px solid #ddd",
                        padding: 8
                      }}
                    >
                      {summary[item.key].length}
                    </td>

                    <td
                      style={{
                        borderTop: "1px solid #ddd",
                        padding: 8
                      }}
                    >
                      {sourceAssessment(summary[item.key])}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h5 style={{ marginTop: 20 }}>
            Outstanding evidence requests
          </h5>

          <ul>
            {REQUIREMENTS.filter(item =>
              !summary[item.key].length ||
              summary[item.key].every(
                record =>
                  record.sourceKind === "operator_note"
              )
            ).map(item => (
              <li key={item.key}>
                {item.label}: {item.ask}
              </li>
            ))}
          </ul>

          <p>
            Separate UK VAT-adviser review is required.
            An answer from CJ about DDP shipping does not
            establish the VAT treatment of Yearbe's
            retail sale.
          </p>

          <h5 style={{ marginTop: 20 }}>
            Recorded evidence details
          </h5>

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 12,
              marginBottom: 12
            }}
          >
            <label>
              Evidence type{" "}
              <select
                value={typeFilter}
                onChange={e =>
                  setTypeFilter(e.target.value)
                }
              >
                <option value="all">All types</option>

                {REQUIREMENTS.map(item => (
                  <option
                    key={item.key}
                    value={item.key}
                  >
                    {item.label}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Source{" "}
              <select
                value={sourceFilter}
                onChange={e =>
                  setSourceFilter(e.target.value)
                }
              >
                <option value="all">All sources</option>

                {Object.entries(SOURCE_LABELS).map(
                  ([value, label]) => (
                    <option
                      key={value}
                      value={value}
                    >
                      {label}
                    </option>
                  )
                )}
              </select>
            </label>

            <label>
              Search{" "}
              <input
                type="search"
                value={search}
                onChange={e =>
                  setSearch(e.target.value)
                }
                placeholder="Reference or evidence text"
              />
            </label>
          </div>

          {shown.length === 0 ? (
            <p>No records match your filters.</p>
          ) : (
            <ul>
              {shown.map(record => (
                <li
                  key={record.id}
                  style={{ marginBottom: 16 }}
                >
                  <strong>
                    {REQUIREMENTS.find(
                      item =>
                        item.key === record.evidenceType
                    )?.label}
                  </strong>

                  {record.variantId
                    ? ` — variant ${record.variantId}`
                    : " — whole checkout"}

                  <div>{record.evidenceValue}</div>

                  <div>
                    Source:{" "}
                    {SOURCE_LABELS[record.sourceKind]}
                    {" | "}
                    Reference: {record.sourceReference}
                  </div>

                  {record.note && (
                    <div>Note: {record.note}</div>
                  )}

                  <small>
                    Recorded{" "}
                    {new Date(
                      record.recordedAt
                    ).toLocaleString("en-GB")};
                    status: unverified
                  </small>
                </li>
              ))}
            </ul>
          )}

          <p>
            <strong>
              Payment approval: No. UK taxes and
              import charges: Unverified.
            </strong>
          </p>
        </>
      )}
    </section>
  );
}
