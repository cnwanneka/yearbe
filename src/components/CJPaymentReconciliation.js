
"use strict";

import React, {
  useEffect,
  useRef,
  useState
} from "react";

const API_URL =
  "http://localhost:3001/api/cj/checkout/payment-reconciliation";

const REQUEST_TIMEOUT_MS = 25000;

function formatGBP(pence) {
  return Number.isSafeInteger(pence) && pence >= 0
    ? `£${(pence / 100).toFixed(2)}`
    : "Unavailable";
}

function validateReport(
  data,
  checkoutId,
  checkoutRevision,
  trustedAmountPence
) {
  const validStatuses = [
    "no_payment_record",
    "db_lock_test_only",
    "investigation_required"
  ];

  if (
    !data ||
    data.success !== true ||
    data.mode !== "cj_payment_record_reconciliation_preview" ||
    data.checkoutId !== checkoutId ||
    data.checkoutRevision !== checkoutRevision ||
    data.currency !== "GBP" ||
    data.trustedQuotedTotalPence !== trustedAmountPence ||
    !validStatuses.includes(data.status) ||
    !Number.isSafeInteger(data.recordCount) ||
    data.recordCount < 0 ||
    data.recordCount > 3 ||
    !Array.isArray(data.records) ||
    data.records.length !== data.recordCount ||
    data.recordsTruncated !== (data.records.length === 3) ||
    typeof data.investigationRequired !== "boolean" ||
    !Array.isArray(data.issues) ||
    !data.issues.every(issue => typeof issue === "string") ||
    !Array.isArray(data.blockers) ||
    !data.blockers.every(blocker => typeof blocker === "string") ||
    data.readOnly !== true ||
    data.previewOnly !== true ||
    data.paymentAllowed !== false ||
    data.readyForPayment !== false ||
    data.stripePaymentIntentCreatedByThisCheck !== false ||
    data.supplierOrderCreatedByThisCheck !== false
  ) {
    throw new Error(
      "Invalid payment reconciliation response"
    );
  }

  for (const record of data.records) {
    if (
      typeof record.testRecordId !== "string" ||
      !Number.isSafeInteger(record.checkoutRevision) ||
      !Number.isSafeInteger(record.recordedAmountPence) ||
      typeof record.status !== "string" ||
      typeof record.hasStripePaymentIntentReference !== "boolean" ||
      typeof record.dbLockTestOnly !== "boolean"
    ) {
      throw new Error(
        "Invalid payment reconciliation record"
      );
    }
  }

  if (
    data.status === "no_payment_record" &&
    (
      data.recordCount !== 0 ||
      data.investigationRequired !== false ||
      data.issues.length !== 0
    )
  ) {
    throw new Error("Inconsistent empty payment report");
  }

  if (
    data.status === "db_lock_test_only" &&
    (
      data.recordCount !== 1 ||
      data.records[0].dbLockTestOnly !== true ||
      data.investigationRequired !== false ||
      data.issues.length !== 0
    )
  ) {
    throw new Error("Inconsistent DB test-payment report");
  }

  if (
    data.status === "investigation_required" &&
    (
      data.investigationRequired !== true ||
      data.issues.length === 0
    )
  ) {
    throw new Error("Inconsistent investigation report");
  }

  if (
    data.status !== "investigation_required" &&
    data.investigationRequired === true
  ) {
    throw new Error(
      "Unexpected payment reconciliation status"
    );
  }
}

export default function CJPaymentReconciliation({
  checkoutId,
  checkoutRevision,
  checkoutToken,
  trustedAmountPence,
  enabled = false
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState(null);

  const requestRef = useRef(null);

  useEffect(() => {
    requestRef.current?.abort();
    setReport(null);
    setError("");
  }, [
    checkoutId,
    checkoutRevision,
    trustedAmountPence,
    enabled
  ]);

  useEffect(() => {
    return () => {
      requestRef.current?.abort();
    };
  }, []);

  const currentReport =
    enabled &&
    report?.checkoutId === checkoutId &&
    report?.checkoutRevision === checkoutRevision &&
    report?.trustedQuotedTotalPence === trustedAmountPence
      ? report
      : null;

  async function reviewPaymentRecords() {
    if (
      process.env.NODE_ENV !== "development" ||
      !enabled ||
      !checkoutId ||
      !checkoutToken ||
      !Number.isSafeInteger(checkoutRevision) ||
      checkoutRevision < 1 ||
      !Number.isSafeInteger(trustedAmountPence) ||
      trustedAmountPence <= 0 ||
      loading ||
      requestRef.current
    ) {
      return;
    }

    const controller = new AbortController();
    requestRef.current = controller;

    setLoading(true);
    setError("");
    setReport(null);

    const timeout = setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        cache: "no-store",
        body: JSON.stringify({
          checkoutId,
          checkoutRevision,
          checkoutToken
        }),
        signal: controller.signal
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data?.error ||
          "Payment reconciliation is unavailable"
        );
      }

      validateReport(
        data,
        checkoutId,
        checkoutRevision,
        trustedAmountPence
      );

      if (
        !controller.signal.aborted &&
        requestRef.current === controller
      ) {
        setReport(data);
      }

    } catch (requestError) {
      if (requestRef.current === controller) {
        setError(
          controller.signal.aborted
            ? "Payment review cancelled or timed out."
            : requestError.message ||
              "Unable to review payment records"
        );
      }

    } finally {
      clearTimeout(timeout);

      if (requestRef.current === controller) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <section
      aria-label="CJ payment reconciliation"
      style={{
        marginTop: "20px",
        padding: "16px",
        border: "1px solid #b7d3e5",
        borderRadius: "8px",
        backgroundColor: "#f8fbff"
      }}
    >
      <h4>Payment Reconciliation — Preview Only</h4>

      <p>
        Review any database-only payment test records
        associated with this checkout. This does not
        contact Stripe, authorise payment or place
        a supplier order.
      </p>

      <button
        type="button"
        onClick={reviewPaymentRecords}
        disabled={
          !enabled ||
          loading ||
          Boolean(requestRef.current)
        }
      >
        {loading
          ? "Checking Payment Records..."
          : "Review Payment Records"}
      </button>

      {!enabled && (
        <p>
          An authenticated preview checkout is required.
        </p>
      )}

      {error && (
        <p role="alert">{error}</p>
      )}

      {currentReport && (
        <div
          role="status"
          style={{ marginTop: "15px" }}
        >
          <p>
            <strong>Checkout revision:</strong>{" "}
            {currentReport.checkoutRevision}
          </p>

          <p>
            <strong>Trusted provisional amount:</strong>{" "}
            {formatGBP(
              currentReport.trustedQuotedTotalPence
            )}
          </p>

          <p>
            <strong>Database records returned:</strong>{" "}
            {currentReport.recordCount}
          </p>

          {currentReport.status ===
            "no_payment_record" && (
            <p>
              <strong>Result:</strong>{" "}
              No payment test record exists for
              this checkout. No Stripe payment
              has been established.
            </p>
          )}

          {currentReport.status ===
            "db_lock_test_only" && (
            <p>
              <strong>Result:</strong>{" "}
              A matching database-only lock-test
              record exists. This is not proof
              of a Stripe payment.
            </p>
          )}

          {currentReport.status ===
            "investigation_required" && (
            <p
              role="alert"
              style={{ color: "#a61b1b" }}
            >
              <strong>
                Manual investigation required.
              </strong>{" "}
              The checkout or its payment
              records contain an unexpected condition.
              Do not treat these records as payment.
            </p>
          )}

          {currentReport.records.length > 0 && (
            <>
              <h5>Recorded payment-test information</h5>

              <ul>
                {currentReport.records.map(
                  (record, index) => (
                    <li
                      key={`${record.testRecordId}-${index}`}
                      style={{ marginBottom: "12px" }}
                    >
                      <strong>
                        Record {record.testRecordId}
                      </strong>

                      <div>
                        Recorded amount:{" "}
                        {formatGBP(
                          record.recordedAmountPence
                        )}
                      </div>

                      <div>
                        Status: {record.status}
                      </div>

                      <div>
                        Revision:{" "}
                        {record.checkoutRevision}
                      </div>

                      <div>
                        DB-only lock test:{" "}
                        {record.dbLockTestOnly
                          ? "Yes"
                          : "No — investigate"}
                      </div>

                      <div>
                        Stripe PaymentIntent reference:{" "}
                        {record.hasStripePaymentIntentReference
                          ? "Present — investigate"
                          : "None"}
                      </div>
                    </li>
                  )
                )}
              </ul>
            </>
          )}

          {currentReport.recordsTruncated && (
            <p>
              Three records were returned.
              Additional records may exist;
              manual database review is required.
            </p>
          )}

          {currentReport.issues.length > 0 && (
            <>
              <h5>Issues requiring investigation</h5>

              <ul>
                {currentReport.issues.map(
                  (issue, index) => (
                    <li key={index}>{issue}</li>
                  )
                )}
              </ul>
            </>
          )}

          <h5>Remaining payment restrictions</h5>

          <ul>
            {currentReport.blockers.map(
              (blocker, index) => (
                <li key={index}>{blocker}</li>
              )
            )}
          </ul>

          <p>
            <strong>Payment allowed:</strong> No
          </p>

          <p>
            <strong>Stripe payment created by this review:</strong>{" "}
            No
          </p>

          <p>
            <strong>CJ supplier order created:</strong> No
          </p>
        </div>
      )}
    </section>
  );
}
