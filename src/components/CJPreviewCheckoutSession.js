

// Yearbe CJ preview checkout — warehouse-integrated payment readiness (read-only)
import React, {
  useEffect,
  useRef,
  useState
} from "react";
import CJProductEvidenceLibrary from "./CJProductEvidenceLibrary";
import CJImportEvidenceReview from "./CJImportEvidenceReview";
import CJCheckoutPriceReview from "./CJCheckoutPriceReview";
import CJPaymentReconciliation from "./CJPaymentReconciliation";

const API_BASE =
  "http://localhost:3001/api/cj/checkout";

const REQUEST_TIMEOUT = 90000;


// Validate checkout session API responses
function checkResponse(
  data,
  destination,
  expectedId
) {

  const amountValid =
    Number.isSafeInteger(data?.amountPence) &&
    data.amountPence > 0 &&
    Number.isFinite(Number(data?.totalGBP)) &&
    Math.round(Number(data.totalGBP) * 100) ===
      data.amountPence;

  const validStatuses = [
    "preview_validated",
    "expired",
    "revalidation_required"
  ];

  if (
    data?.success !== true ||
    data.previewOnly !== true ||
    data.paymentAllowed !== false ||
    data.currency !== "GBP" ||
    data.destination !== destination ||
    typeof data.checkoutId !== "string" ||
    !validStatuses.includes(data.status) ||
    !amountValid ||
    !Number.isFinite(Date.parse(data.expiresAt)) ||
    (
      data.status === "preview_validated" &&
      data.validated !== true
    ) ||
    (
      data.status !== "preview_validated" &&
      data.validated !== false
    ) ||
    (
      expectedId &&
      data.checkoutId !== expectedId
    )
  ) {

    throw new Error(
      "Invalid CJ checkout session response"
    );
  }
}


// Secure CJ development checkout component
export default function CJPreviewCheckoutSession({

  cjPreviewCart,
  destination,
  postcode,
  initialValidatedTotalGBP

}) {

  // Checkout session information
  const [session, setSession] = useState(null);

  const [cancelled, setCancelled] =
    useState(false);

  // Token stays in React memory only
  const [checkoutToken, setCheckoutToken] =
    useState("");

  // Request states
  const [busy, setBusy] = useState("");

  const [error, setError] = useState("");

  // Payment readiness results
  const [
    paymentReadiness,
    setPaymentReadiness
  ] = useState(null);

  const [lockTest, setLockTest] = useState(null);

  const [lockTestMessage, setLockTestMessage] = useState("");

  const [
    verificationFailed,
    setVerificationFailed
  ] = useState(false);

  const [now, setNow] =
    useState(Date.now());

  const controllerRef = useRef(null);

  const [stripeGuardResult, setStripeGuardResult] =
    useState(null);

  // Read-only results from CJ warehouse inventory checks
  const [warehouseCheck, setWarehouseCheck] =
    useState(null);


  const [ukTaxPreview, setUKTaxPreview] = useState(null);
  const [importShippingPreview, setImportShippingPreview] = useState(null);
  // Evidence entries are supplier/operator reports and remain unverified.
  const [evidenceResult, setEvidenceResult] = useState(null);
  const [evidenceForm, setEvidenceForm] = useState({
    evidenceType: "goods_value_breakdown",
    sourceKind: "cj_supplier_message",
    sourceReference: "",
    evidenceValue: "",
    note: "",
    variantId: ""
  });

  // Update expiry display every second
  useEffect(() => {

    const timer = setInterval(
      () => setNow(Date.now()),
      1000
    );

    return () => clearInterval(timer);

  }, []);


  // Cancel pending requests on unmount
  useEffect(() => {

    return () => {
      controllerRef.current?.abort();
    };

  }, []);


  // Determine checkout expiry
  const expiryTime = session
    ? Date.parse(session.expiresAt)
    : NaN;

  const locallyExpired =
    Boolean(session) &&
    Number.isFinite(expiryTime) &&
    now >= expiryTime;


  // Current effective checkout status
  const effectiveStatus = !session
    ? ""
    : locallyExpired
      ? "expired"
      : session.status;


  // A validated session must also be unexpired
  const currentlyValidated =
    effectiveStatus === "preview_validated" &&
    session?.validated === true &&
    !verificationFailed;


  // Compare supplier's latest price
  // with the earlier validated basket price
  const priceChanged =
    Boolean(session) &&
    session.amountPence !==
      Math.round(
        Number(initialValidatedTotalGBP) * 100
      );


  // Only show payment readiness for the
  // matching, currently valid checkout revision
  const currentPaymentReadiness =
    paymentReadiness &&
    currentlyValidated &&
    paymentReadiness.checkoutId ===
      session?.checkoutId &&
    paymentReadiness.checkoutRevision ===
      session?.revision &&
    paymentReadiness.validatedSubtotalPence ===
      session?.amountPence
      ? paymentReadiness
      : null;


  // Shared API request helper
  async function sendRequest(action, payload) {

    const controller = new AbortController();

    controllerRef.current = controller;

    const timeout = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT
    );

    try {

      const response = await fetch(
        `${API_BASE}/${action}`,
        {
          method: "POST",

          headers: {
            "Content-Type": "application/json"
          },

          body: JSON.stringify(payload),

          signal: controller.signal
        }
      );

      const data = await response
        .json()
        .catch(() => null);

      if (controller.signal.aborted) {
        throw new Error("Request timed out");
      }

      if (
        !response.ok ||
        data?.success !== true
      ) {

        throw new Error(
          data?.error ||
          `CJ checkout request failed (HTTP ${response.status})`
        );
      }

      return data;

    } finally {

      clearTimeout(timeout);

      if (
        controllerRef.current === controller
      ) {

        controllerRef.current = null;
      }
    }
  }


  // Create, check, revalidate or cancel
  // an authenticated checkout session
  async function runAction(action) {

    if (
      process.env.NODE_ENV !== "development" ||
      busy ||
      controllerRef.current
    ) {
      return;
    }

    setBusy(action);
    setError("");

    // Never reuse previous checks after a checkout operation.
    setEvidenceResult(null);
    setPaymentReadiness(null);
    setUKTaxPreview(null);
    setImportShippingPreview(null);
    setWarehouseCheck(null);
    setStripeGuardResult(null);

    try {

      let data;

      // CREATE
      if (action === "create") {

        if (session) {
          throw new Error(
            "A checkout session already exists"
          );
        }

        const items = cjPreviewCart.map(item => ({
          variantId: Number(item.variantId),
          quantity: Number(item.quantity),
          shippingMethod: item.shippingMethod
        }));

        data = await sendRequest("create", {
          items,
          destination,
          postcode: postcode.trim()
        });

        checkResponse(data, destination);

        if (
          !/^[a-f0-9]{64}$/.test(
            data.checkoutToken || ""
          )
        ) {

          throw new Error(
            "Invalid checkout access token"
          );
        }

        // Do not display or persist the token
        const {
          checkoutToken: token,
          ...sessionDetails
        } = data;

        setCheckoutToken(token);
        setSession(sessionDetails);
        setCancelled(false);

      }

      // CANCEL
      else if (action === "cancel") {

        if (!session || !checkoutToken) {

          throw new Error(
            "No checkout session available"
          );
        }

        const checkoutId = session.checkoutId;

        data = await sendRequest("cancel", {
          checkoutId,
          checkoutToken
        });

        if (
          data.success !== true ||
          data.checkoutId !== checkoutId ||
          data.status !== "cancelled" ||
          data.validated !== false ||
          data.previewOnly !== true ||
          data.paymentAllowed !== false
        ) {

          throw new Error(
            "Invalid checkout cancellation response"
          );
        }

        // Forget the revoked checkout and token
        setSession(null);
        setCheckoutToken("");
        setCancelled(true);

      }

      // STATUS or REVALIDATE
      else {

        if (
          action !== "status" &&
          action !== "revalidate"
        ) {
          throw new Error(
            "Unsupported checkout action"
          );
        }

        if (!session || !checkoutToken) {

          throw new Error(
            "No checkout session available"
          );
        }

        const checkoutId = session.checkoutId;

        data = await sendRequest(action, {
          checkoutId,
          checkoutToken
        });

        checkResponse(
          data,
          destination,
          checkoutId
        );

        const {
          checkoutToken: ignoredToken,
          ...sessionDetails
        } = data;

        setSession(sessionDetails);
      }

      setVerificationFailed(false);
      setNow(Date.now());

    } catch (requestError) {

      setError(
        requestError.name === "AbortError"
          ? "Request cancelled or timed out."
          : requestError.message
      );

      if (session) {

        // Fail closed if checkout verification
        // cannot be completed
        setVerificationFailed(true);
      }

    } finally {

      setBusy("");
    }
  }


  // NEW: Check CJ Stripe payment readiness.
  // This is read-only and cannot create
  // a payment or supplier order.
  async function checkPaymentReadiness() {

    if (
      process.env.NODE_ENV !== "development" ||
      !session ||
      !checkoutToken ||
      busy ||
      controllerRef.current
    ) {
      return;
    }

    setBusy("preflight");
    setError("");
    setPaymentReadiness(null);
    setUKTaxPreview(null);
    setImportShippingPreview(null);
    setStripeGuardResult(null);
    setWarehouseCheck(null);

    try {

      const data = await sendRequest(
        "payment-preflight",
        {
          checkoutId: session.checkoutId,
          checkoutToken,
          checkoutRevision: session.revision
        }
      );

      // Verify the response belongs to the
      // exact authenticated checkout revision
      if (
        data.success !== true ||
        data.checkoutId !== session.checkoutId ||
        data.checkoutRevision !== session.revision ||
        data.validatedSubtotalPence !==
          session.amountPence ||
        data.currency !== "GBP" ||
        data.previewOnly !== true ||
        data.paymentAllowed !== false ||
        data.readyForPayment !== false ||
        data.stripePaymentIntentCreated !== false ||
        data.supplierOrderCreated !== false ||
        !data.warehouseEligibility ||
        !["checked", "unavailable"].includes(
          data.warehouseEligibility.status
        ) ||
        typeof data.warehouseEligibility.warehouseStockCandidate !== "boolean" ||
        data.warehouseEligibility.inventoryReserved !== false ||
        data.warehouseEligibility.approvedForPayment !== false ||
        !data.importShippingAssessment ||
        !["evidence_required", "unavailable"].includes(
          data.importShippingAssessment.status
        ) ||
        data.importShippingAssessment.importShippingVerified !== false ||
        data.importShippingAssessment.approvedForPayment !== false ||
        !Array.isArray(data.blockers) ||
        data.blockers.length === 0 ||
        !data.blockers.every(
          blocker => typeof blocker === "string"
        )
      ) {

        throw new Error(
          "Invalid payment-readiness response"
        );
      }

      setPaymentReadiness(data);
      setNow(Date.now());

    } catch (requestError) {

      setError(
        requestError.name === "AbortError"
          ? "Payment readiness check timed out."
          : requestError.message
      );

    } finally {

      setBusy("");
    }
  }


  // Development-only database locking tests.
  // No Stripe PaymentIntent or CJ order is created.
  async function runPaymentLockTest(action) {

    if (
      process.env.NODE_ENV !== "development" ||
      !session ||
      !checkoutToken ||
      busy ||
      controllerRef.current
    ) {
      return;
    }

    if (
      action !== "create" &&
      action !== "discard"
    ) {
      return;
    }

    if (
      action === "create" &&
      !currentlyValidated
    ) {
      setError(
        "Revalidate the checkout before creating a lock test."
      );
      return;
    }

    setBusy(`lock-${action}`);
    setError("");
    setLockTestMessage("");
    setPaymentReadiness(null);
    setUKTaxPreview(null);
    setImportShippingPreview(null);
    setStripeGuardResult(null);
    setWarehouseCheck(null);

    try {

      const request = {
        checkoutId: session.checkoutId,
        checkoutToken
      };

      if (action === "create") {
        request.checkoutRevision = session.revision;
      }

      const data = await sendRequest(
        `payment-lock-test/${action}`,
        request
      );

      if (
        data.success !== true ||
        data.mode !== "database_lock_test" ||
        data.checkoutId !== session.checkoutId ||
        data.previewOnly !== true ||
        data.paymentAllowed !== false ||
        data.stripePaymentIntentCreated !== false ||
        data.supplierOrderCreated !== false
      ) {
        throw new Error(
          "Invalid database-lock test response"
        );
      }

      if (action === "create") {

        if (
          data.checkoutRevision !== session.revision ||
          data.amountPence !== session.amountPence ||
          data.currency !== "GBP" ||
          typeof data.idempotent !== "boolean" ||
          data.taxVerified !== false ||
          data.warehouseInventoryVerified !== false ||
          data.testRecordId == null
        ) {
          throw new Error(
            "Database-lock test details do not match checkout"
          );
        }

        setLockTest({
          id: data.testRecordId,
          revision: data.checkoutRevision,
          amountPence: data.amountPence,
          idempotent: data.idempotent
        });

        setLockTestMessage(
          data.idempotent
            ? "Existing DB-only test record reused. No duplicate created."
            : "DB-only test record created successfully."
        );

      } else {

        if (data.discarded !== true) {
          throw new Error(
            "Database-lock test was not discarded"
          );
        }

        setLockTest(null);

        // Require status verification after removal.
        setVerificationFailed(true);

        setLockTestMessage(
          "DB-only test record discarded. Check session status before continuing."
        );
      }

    } catch (requestError) {

      setError(
        requestError.name === "AbortError"
          ? "Database-lock test timed out."
          : requestError.message
      );

    } finally {

      setBusy("");
    }
  }

  async function checkStripePaymentGuard() {
    if (
      !session ||
      !checkoutToken ||
      busy ||
      controllerRef.current
    ) {
      return;
    }

    setBusy("stripe-guard");
    setError("");
    setStripeGuardResult(null);
    setUKTaxPreview(null);
    setImportShippingPreview(null);
    setPaymentReadiness(null);
    setWarehouseCheck(null);

    try {
      const data = await sendRequest(
        "payment-attempt/prepare",
        {
          checkoutId: session.checkoutId,
          checkoutToken,
          checkoutRevision: session.revision
        }
      );

      if (
        data.success !== true ||
        data.mode !==
          "cj_stripe_payment_preparation" ||
        data.checkoutId !== session.checkoutId ||
        data.checkoutRevision !== session.revision ||
        data.trustedAmountPence !== session.amountPence ||
        data.readyForPayment !== false ||
        data.paymentAllowed !== false ||
        data.paymentRecordCreated !== false ||
        data.stripePaymentIntentCreated !== false ||
        data.supplierOrderCreated !== false ||
        !data.warehouseEligibility ||
        !["checked", "unavailable"].includes(
          data.warehouseEligibility.status
        ) ||
        typeof data.warehouseEligibility.warehouseStockCandidate !== "boolean" ||
        data.warehouseEligibility.inventoryReserved !== false ||
        data.warehouseEligibility.approvedForPayment !== false ||
        !data.importShippingAssessment ||
        !["evidence_required", "unavailable"].includes(
          data.importShippingAssessment.status
        ) ||
        data.importShippingAssessment.importShippingVerified !== false ||
        data.importShippingAssessment.approvedForPayment !== false ||
        !Array.isArray(data.blockers)
      ) {
        throw new Error(
          "Unexpected CJ payment preparation response"
        );
      }

      setStripeGuardResult(data);

    } catch (error) {
      setError(error.message);
    } finally {
      setBusy("");
    }
  }


  // Development-only: read live CJ warehouse inventory.
  // This does not reserve stock, take payment or create a CJ order.
  async function checkWarehouseStock() {
    if (
      process.env.NODE_ENV !== "development" ||
      !session ||
      !checkoutToken ||
      !currentlyValidated ||
      busy ||
      controllerRef.current
    ) {
      return;
    }

    setBusy("warehouse-stock");
    setError("");
    setWarehouseCheck(null);
    setPaymentReadiness(null);
    setUKTaxPreview(null);
    setImportShippingPreview(null);
    setStripeGuardResult(null);

    try {
      const data = await sendRequest(
        "warehouse-stock",
        {
          checkoutId: session.checkoutId,
          checkoutToken,
          checkoutRevision: session.revision
        }
      );

      if (
        data.success !== true ||
        data.mode !== "cj_warehouse_stock_check" ||
        data.checkoutId !== session.checkoutId ||
        data.checkoutRevision !== session.revision ||
        data.previewOnly !== true ||
        data.readyForPayment !== false ||
        data.paymentAllowed !== false ||
        data.inventoryReserved !== false ||
        data.stripePaymentIntentCreated !== false ||
        data.supplierOrderCreated !== false ||
        typeof data.warehouseStockCandidate !== "boolean" ||
        !Array.isArray(data.commonWarehouseCountries) ||
        !data.commonWarehouseCountries.every(
          code => typeof code === "string"
        ) ||
        !Array.isArray(data.items) ||
        !data.items.every(
          item =>
            Number.isSafeInteger(item.variantId) &&
            Number.isSafeInteger(item.quantity) &&
            item.quantity > 0 &&
            typeof item.warehouseStockCandidate === "boolean" &&
            Array.isArray(item.warehouses)
        ) ||
        !Array.isArray(data.blockers) ||
        !data.blockers.every(
          blocker => typeof blocker === "string"
        )
      ) {
        throw new Error(
          "Invalid CJ warehouse eligibility response"
        );
      }

      setWarehouseCheck(data);

    } catch (requestError) {
      setError(
        requestError.name === "AbortError"
          ? "CJ warehouse stock check timed out."
          : requestError.message ||
            "Unable to verify CJ warehouse stock"
      );

    } finally {
      setBusy("");
    }
  }


  // Read-only UK tax status based on authenticated checkout details.
  async function checkUKRetailTax() {
    if (
      process.env.NODE_ENV !== "development" ||
      !session || !checkoutToken || !currentlyValidated ||
      busy || controllerRef.current
    ) return;

    setBusy("uk-tax");
    setError("");
    setUKTaxPreview(null);
    setImportShippingPreview(null);
    try {
      const data = await sendRequest("uk-retail-tax", {
        checkoutId: session.checkoutId,
        checkoutToken,
        checkoutRevision: session.revision
      });
      if (
        data.success !== true ||
        data.mode !== "cj_uk_retail_tax_preview" ||
        data.status !== "unverified" ||
        data.checkoutId !== session.checkoutId ||
        data.checkoutRevision !== session.revision ||
        data.trustedQuotedTotalPence !== session.amountPence ||
        data.quoteCurrency !== "GBP" ||
        data.readOnly !== true ||
        data.finalRetailTaxVerified !== false ||
        data.approvedForPayment !== false ||
        data.readyForPayment !== false ||
        data.previewOnly !== true ||
        data.paymentAllowed !== false ||
        data.stripePaymentIntentCreated !== false ||
        data.supplierOrderCreated !== false ||
        data.finalCustomerPayablePence !== null ||
        !Array.isArray(data.blockers)
      ) throw new Error("Invalid UK retail-tax preview response");
      setUKTaxPreview(data);
    } catch (requestError) {
      setError(requestError.message || "UK tax check unavailable");
    } finally {
      setBusy("");
    }
  }

  // Read-only import/shipping review from the authenticated checkout.
  async function checkImportShipping() {
    if (
      process.env.NODE_ENV !== "development" ||
      !session || !checkoutToken || !currentlyValidated ||
      busy || controllerRef.current
    ) return;

    setBusy("import-shipping");
    setError("");
    setImportShippingPreview(null);

    try {
      const data = await sendRequest("uk-import-shipping", {
        checkoutId: session.checkoutId,
        checkoutToken,
        checkoutRevision: session.revision
      });

      if (
        data.success !== true ||
        data.mode !== "cj_uk_import_shipping_preview" ||
        data.status !== "evidence_required" ||
        data.readOnly !== true ||
        data.checkoutId !== session.checkoutId ||
        data.checkoutRevision !== session.revision ||
        data.trustedQuotedTotalPence !== session.amountPence ||
        data.quoteCurrency !== "GBP" ||
        data.previewOnly !== true ||
        data.paymentAllowed !== false ||
        data.readyForPayment !== false ||
        data.inventoryReserved !== false ||
        data.importShippingVerified !== false ||
        data.approvedForPayment !== false ||
        data.stripePaymentIntentCreated !== false ||
        data.supplierOrderCreated !== false ||
        data.intrinsicGoodsValuePence !== null ||
        data.finalCustomerPayablePence !== null ||
        data.thresholdBand !== "unknown" ||
        !Number.isSafeInteger(data.recordedEvidenceCount) ||
        data.evidenceVerificationStatus !== "unverified" ||
        !Array.isArray(data.recordedEvidence) ||
        !Array.isArray(data.selectedShippingMethods) ||
        !Array.isArray(data.blockers) ||
        !data.blockers.every(b => typeof b === "string")
      ) {
        throw new Error("Invalid UK import/shipping assessment response");
      }

      setImportShippingPreview(data);
    } catch (requestError) {
      setError(requestError.message || "Import/shipping review unavailable");
    } finally {
      setBusy("");
    }
  }


  function updateEvidenceForm(field, value) {
    setEvidenceForm(prev => ({ ...prev, [field]: value }));
  }

  function ensureEvidenceResponse(data, mode) {
    if (
      data.success !== true ||
      data.mode !== mode ||
      data.checkoutId !== session?.checkoutId ||
      data.checkoutRevision !== session?.revision ||
      data.evidenceVerificationStatus !== "unverified" ||
      data.previewOnly !== true ||
      data.paymentAllowed !== false ||
      data.readyForPayment !== false ||
      data.importShippingVerified !== false ||
      data.approvedForPayment !== false ||
      data.stripePaymentIntentCreated !== false ||
      data.supplierOrderCreated !== false
    ) throw new Error("Unexpected supplier-evidence response");
  }

  async function loadImportEvidence() {
    if (!session || !checkoutToken || !currentlyValidated || busy || controllerRef.current) return;
    setBusy("evidence-load");
    setError("");
    setEvidenceResult(null);
    try {
      const data = await sendRequest("import-evidence/list", {
        checkoutId: session.checkoutId,
        checkoutToken,
        checkoutRevision: session.revision
      });
      ensureEvidenceResponse(data, "cj_import_evidence_list");
      if (!Array.isArray(data.records) || data.evidenceCount !== data.records.length) {
        throw new Error("Invalid supplier-evidence list");
      }
      setEvidenceResult(data);
    } catch (err) {
      setError(err.message || "Unable to load supplier evidence");
    } finally {
      setBusy("");
    }
  }

  async function recordImportEvidence() {
    if (!session || !checkoutToken || !currentlyValidated || busy || controllerRef.current) return;
    setBusy("evidence-add");
    setError("");
    setEvidenceResult(null);
    try {
      const payload = {
        checkoutId: session.checkoutId,
        checkoutToken,
        checkoutRevision: session.revision,
        evidenceType: evidenceForm.evidenceType,
        sourceKind: evidenceForm.sourceKind,
        evidenceValue: evidenceForm.evidenceValue.trim(),
        sourceReference: evidenceForm.sourceReference.trim(),
        note: evidenceForm.note.trim(),
        ...(evidenceForm.variantId
          ? { variantId: Number(evidenceForm.variantId) }
          : {})
      };
      const data = await sendRequest("import-evidence/add", payload);
      ensureEvidenceResponse(data, "cj_import_evidence_recorded");
      if (!data.record || data.record.verificationStatus !== "unverified") {
        throw new Error("Evidence was not returned as unverified");
      }
      setEvidenceForm(prev => ({
        ...prev, sourceReference: "", evidenceValue: "", note: ""
      }));
      // The import assessment must be re-run; recorded claims cannot approve it.
      setImportShippingPreview(null);
      setPaymentReadiness(null);
      setStripeGuardResult(null);
      setEvidenceResult({
        ...data,
        mode: "cj_import_evidence_list",
        records: [data.record],
        evidenceCount: data.evidenceCount,
        partialList: true
      });
    } catch (err) {
      setError(err.message || "Unable to record supplier evidence");
    } finally {
      setBusy("");
    }
  }

  return (

    <div
      style={{
        marginTop: "25px",
        padding: "20px",
        border: "1px solid #b7d3e5",
        borderRadius: "8px",
        backgroundColor: "#f5fbff"
      }}
    >

      <h3>
        Secure CJ Preview Checkout Session
      </h3>

      <p>
        Create a development checkout session
        using a fresh supplier validation.
        Payments and supplier orders are disabled.
      </p>


      {/* Cancellation confirmation */}

      {!session && cancelled && (

        <p role="status">
          Checkout session cancelled successfully.
          A new supplier validation is required
          before any future checkout payment.
        </p>

      )}


      {/* Create checkout session */}

      {!session && (

        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => runAction("create")}
        >
          {busy === "create"
            ? "Creating Checkout Session..."
            : "Create Preview Checkout Session"}
        </button>

      )}


      {/* Existing checkout session */}

      {session && (

        <>

          <p>
            <strong>Checkout status:</strong>{" "}
            {verificationFailed
              ? "Verification unavailable"
              : effectiveStatus}
          </p>

          <p>
            <strong>Checkout reference:</strong>{" "}
            {session.checkoutId}
          </p>

          <p>
            <strong>Trusted checkout total:</strong>{" "}
            £{(session.amountPence / 100).toFixed(2)}
          </p>

          <p>
            <strong>Revision:</strong>{" "}
            {session.revision}
          </p>

          <p>
            <strong>Expiry:</strong>{" "}
            {new Date(
              session.expiresAt
            ).toLocaleString("en-GB")}
          </p>

          <p>
            <strong>Session valid:</strong>{" "}
            {currentlyValidated ? "Yes" : "No"}
          </p>

          <p>
            <strong>Payment allowed:</strong> No
          </p>


          {/* Price change information */}

          {priceChanged && (

            <p role="status">
              The server-validated checkout price
              differs from the earlier basket quote.
              Review the new total.
            </p>

          )}


          {/* Conditional inventory warning */}

          {session.conditional && (

            <p>
              Conditional availability: supplier
              procurement may be required.
              Inventory is not guaranteed.
            </p>

          )}


          {/* Expired or invalid checkout warning */}

          {!currentlyValidated && (

            <p role="alert">
              This session is not currently valid.
              Revalidation is required before
              treating its quotation as current.
            </p>

          )}


          {/* Checkout controls */}

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "10px"
            }}
          >

            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => runAction("status")}
            >
              {busy === "status"
                ? "Checking..."
                : "Check Session Status"}
            </button>


            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => runAction("revalidate")}
            >
              {busy === "revalidate"
                ? "Revalidating..."
                : "Revalidate Supplier Quote"}
            </button>


            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => runAction("cancel")}
              style={{
                backgroundColor: "#b00020",
                color: "#fff",
                padding: "10px 16px",
                border: "none",
                borderRadius: "5px",
                cursor: busy
                  ? "not-allowed"
                  : "pointer"
              }}
            >
              {busy === "cancel"
                ? "Cancelling Checkout..."
                : "Cancel Preview Checkout"}
            </button>


            {/* NEW PAYMENT READINESS BUTTON */}

            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={checkPaymentReadiness}
              style={{
                backgroundColor: "#87CEEB",
                color: "#000",
                padding: "10px 16px",
                border: "none",
                borderRadius: "5px",
                fontWeight: "bold",
                cursor: busy
                  ? "not-allowed"
                  : "pointer"
              }}
            >
              {busy === "preflight"
                ? "Checking Payment Readiness..."
                : "Check Payment Readiness"}
            </button>

          </div>


          {/* Development-only database locking tests */}

          <div
            style={{
              marginTop: "24px",
              padding: "16px",
              border: "1px dashed #888",
              borderRadius: "6px"
            }}
          >
            <h4>Database Payment-Locking Test</h4>

            <p>
              Development testing only. These controls
              create or remove a PostgreSQL test record.
              No Stripe payment or supplier order is created.
            </p>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "10px"
              }}
            >
              <button
                type="button"
                disabled={
                  Boolean(busy) ||
                  !currentlyValidated
                }
                onClick={() =>
                  runPaymentLockTest("create")
                }
              >
                {busy === "lock-create"
                  ? "Creating DB Lock..."
                  : "Create DB-Only Lock Test"}
              </button>

              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() =>
                  runPaymentLockTest("discard")
                }
              >
                {busy === "lock-discard"
                  ? "Discarding DB Lock..."
                  : "Discard DB-Only Lock Test"}
              </button>
            </div>

            {lockTest && (
              <div style={{ marginTop: "12px" }}>
                <p>
                  <strong>Test record ID:</strong>{" "}
                  {lockTest.id}
                </p>

                <p>
                  <strong>Locked checkout revision:</strong>{" "}
                  {lockTest.revision}
                </p>

                <p>
                  <strong>Trusted amount:</strong>{" "}
                  £{(lockTest.amountPence / 100).toFixed(2)}
                </p>

                <p>
                  <strong>Existing record reused:</strong>{" "}
                  {lockTest.idempotent ? "Yes" : "No"}
                </p>
              </div>
            )}

            {lockTestMessage && (
              <p role="status">
                {lockTestMessage}
              </p>
            )}
          </div>

          <div style={{ marginTop: "24px" }}>
            <h4>Secure CJ Stripe Payment Guard</h4>

            <p>
              Checks the trusted checkout under a database
              lock. Does not create a payment.
            </p>

            <button
              type="button"
              disabled={Boolean(busy) || !checkoutToken}
              onClick={checkStripePaymentGuard}
            >
              {busy === "stripe-guard"
                ? "Checking Payment Guard..."
                : "Check Locked CJ Payment Guard"}
            </button>

            {stripeGuardResult &&
            stripeGuardResult.checkoutId === session.checkoutId &&
            stripeGuardResult.checkoutRevision === session.revision && (
              <div style={{ marginTop: "12px" }}>
                <p>
                  <strong>Ready for payment:</strong> No
                </p>

                <p>
                  <strong>Trusted total:</strong>{" "}
                  £{(
                    stripeGuardResult.trustedAmountPence / 100
                  ).toFixed(2)}
                </p>

                <p>
                  <strong>Existing payment records:</strong>{" "}
                  {stripeGuardResult.existingPaymentRecords}
                </p>

                <p>
                  <strong>Live warehouse check:</strong>{" "}
                  {stripeGuardResult.warehouseEligibility.status === "checked"
                    ? "Completed"
                    : "Unavailable — checkout remains blocked"}
                </p>
                <p>
                  <strong>CJ warehouse stock candidate:</strong>{" "}
                  {stripeGuardResult.warehouseEligibility.warehouseStockCandidate
                    ? "Yes — not payment approval"
                    : "No"}
                </p>
                <p>
                  <strong>Inventory reserved:</strong> No
                </p>
                <p>
                  <strong>UK retail-tax verification:</strong>{" "}
                  {stripeGuardResult.ukRetailTax?.status === "unverified"
                    ? "Unverified — taxes not calculated"
                    : "Unavailable — checkout blocked"}
                </p>
                <p>
                  <strong>Import/shipping assessment:</strong>{" "}
                  {stripeGuardResult.importShippingAssessment?.status === "evidence_required"
                    ? "Evidence required — not approved"
                    : "Unavailable — checkout remains blocked"}
                </p>
                <p>
                  <strong>Payment blockers:</strong>
                </p>

                <ul>
                  {stripeGuardResult.blockers.map(
                    (blocker, index) => (
                      <li key={index}>{blocker}</li>
                    )
                  )}
                </ul>
              </div>
            )}
          </div>


          {/* Read-only live CJ warehouse inventory check */}
          <div style={{ marginTop: "24px" }}>
            <h4>CJ Warehouse Stock Eligibility</h4>

            <p>
              Check live CJ-managed warehouse stock.
              Factory inventory does not count.
              Payments and supplier orders remain disabled.
            </p>

            <button
              type="button"
              disabled={
                Boolean(busy) ||
                !checkoutToken ||
                !currentlyValidated
              }
              onClick={checkWarehouseStock}
            >
              {busy === "warehouse-stock"
                ? "Checking CJ Warehouse Stock..."
                : "Check CJ Warehouse Stock"}
            </button>

            {warehouseCheck &&
             currentlyValidated &&
             warehouseCheck.checkoutId === session.checkoutId &&
             warehouseCheck.checkoutRevision === session.revision && (
              <div style={{ marginTop: "16px" }} role="status">
                <p>
                  <strong>Warehouse stock candidate:</strong>{" "}
                  {warehouseCheck.warehouseStockCandidate
                    ? "Yes — further checks required"
                    : "No"}
                </p>

                <p>
                  <strong>Common warehouse countries:</strong>{" "}
                  {warehouseCheck.commonWarehouseCountries.length
                    ? warehouseCheck.commonWarehouseCountries.join(", ")
                    : "None verified"}
                </p>

                <h4>Checked Products</h4>

                {warehouseCheck.items.map(item => (
                  <div
                    key={item.variantId}
                    style={{
                      marginBottom: "14px",
                      padding: "12px",
                      border: "1px solid #ddd",
                      borderRadius: "5px"
                    }}
                  >
                    <p><strong>{item.name}</strong></p>
                    <p>Quantity: {item.quantity}</p>
                    <p>
                      Warehouse candidate:{" "}
                      {item.warehouseStockCandidate ? "Yes" : "No"}
                    </p>

                    {item.error && (
                      <p role="alert">{item.error}</p>
                    )}

                    {item.warehouses.length === 0 && (
                      <p>No usable warehouse inventory rows were returned.</p>
                    )}

                    <ul>
                      {item.warehouses.map((warehouse, index) => (
                        <li key={`${warehouse.countryCode || "unknown"}-${index}`}>
                          {warehouse.countryCode || "Unknown warehouse"}:
                          {" "}CJ stock{" "}
                          {warehouse.cjWarehouseStock ?? "unavailable"};
                          {" "}factory stock{" "}
                          {warehouse.factoryStockReported ?? "unavailable"};
                          {" "}verified type{" "}
                          {warehouse.verifiedWarehouseFlag ? "Yes" : "No"};
                          {" "}quantity sufficient{" "}
                          {warehouse.sufficientForQuantity ? "Yes" : "No"}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}

                <h4>Remaining Blockers</h4>
                <ul>
                  {warehouseCheck.blockers.map((blocker, index) => (
                    <li key={`${index}-${blocker}`}>{blocker}</li>
                  ))}
                </ul>

                <p>
                  <strong>
                    Payments disabled. Inventory not reserved.
                    No supplier order created.
                  </strong>
                </p>
              </div>
            )}
          </div>

          {/* Read-only UK retail-tax review */}
          <div style={{ marginTop: "24px" }}>
            <h4>UK Retail-Tax Review</h4>
            <p>
              Yearbe is not VAT registered (owner-declared).
              Tax and import charges are not yet verified.
            </p>
            <button
              type="button"
              disabled={Boolean(busy) || !checkoutToken || !currentlyValidated}
              onClick={checkUKRetailTax}
            >
              {busy === "uk-tax" ? "Checking UK Tax..." : "Check UK Retail Tax"}
            </button>
            {ukTaxPreview && currentlyValidated &&
              ukTaxPreview.checkoutId === session.checkoutId &&
              ukTaxPreview.checkoutRevision === session.revision && (
              <div role="status" style={{ marginTop: "12px" }}>
                <p><strong>Tax assessment:</strong> Not verified</p>
                <p><strong>Territory:</strong> {ukTaxPreview.territory}</p>
                <p><strong>VAT registration:</strong> {ukTaxPreview.merchantVatRegistration}</p>
                <p><strong>Quoted total (not final):</strong> £{(ukTaxPreview.trustedQuotedTotalPence / 100).toFixed(2)}</p>
                <p><strong>UK VAT:</strong> Not calculated</p>
                <p><strong>Import VAT / duty / fees:</strong> Not calculated</p>
                <p><strong>Final customer total:</strong> Not verified</p>
                <h4>Tax blockers</h4>
                <ul>{ukTaxPreview.blockers.map((blocker, i) => (
                  <li key={`${i}-${blocker}`}>{blocker}</li>
                ))}</ul>
                <p><strong>No payments, tax collection or supplier orders have been enabled.</strong></p>
              </div>
            )}
          </div>

          {/* Read-only UK import and shipping responsibility review */}
          <div style={{ marginTop: "24px" }}>
            <h4>UK Import and Shipping Responsibility</h4>
            <p>
              Review the stored checkout's evidence for customs value,
              dispatch location, importer and delivery terms.
              This does not calculate taxes or create an order.
            </p>
            <button
              type="button"
              disabled={Boolean(busy) || !checkoutToken || !currentlyValidated}
              onClick={checkImportShipping}
            >
              {busy === "import-shipping"
                ? "Checking Import Details..."
                : "Check UK Import and Shipping"}
            </button>

            {importShippingPreview && currentlyValidated &&
              importShippingPreview.checkoutId === session.checkoutId &&
              importShippingPreview.checkoutRevision === session.revision && (
              <div role="status" style={{ marginTop: "12px" }}>
                <p><strong>Assessment:</strong> Evidence required</p>
                <p><strong>Delivery territory:</strong> {importShippingPreview.deliveryTerritory}</p>
                <p><strong>Trusted quote (includes delivery):</strong>{" "}
                  £{(importShippingPreview.trustedQuotedTotalPence / 100).toFixed(2)}</p>
                <p><strong>Goods-only consignment value:</strong> Not verified</p>
                <p><strong>£135 threshold classification:</strong> Unknown</p>
                <p><strong>Actual dispatch country:</strong> Not confirmed</p>
                <p><strong>Allocated warehouse:</strong> Not confirmed</p>
                <p><strong>Importer of record:</strong> Not confirmed</p>
                <p><strong>Delivery terms (DDP/DAP):</strong> Not confirmed</p>
                <p><strong>Who pays border charges:</strong> Not confirmed</p>
                <p><strong>Customs HS code:</strong> Not verified</p>
                <p><strong>Supplier procurement reported:</strong>{" "}
                  {importShippingPreview.supplierProcurementReported
                    ? "Yes" : "Not confirmed"}</p>
                <p><strong>Selected shipping method(s):</strong>{" "}
                  {importShippingPreview.selectedShippingMethods.length
                    ? importShippingPreview.selectedShippingMethods.join(", ")
                    : "Not recorded"}
                  {" "}(not confirmation of import terms)
                </p>
                <p><strong>Final customer total:</strong> Not verified</p>
                <p><strong>Evidence entries recorded:</strong>{" "}
                  {importShippingPreview.recordedEvidenceCount} (all unverified)</p>
                <h4>Missing Evidence and Blockers</h4>
                <ul>
                  {importShippingPreview.blockers.map((blocker, i) => (
                    <li key={`${i}-${blocker}`}>{blocker}</li>
                  ))}
                </ul>
                <p><strong>
                  CJ payments, tax collection, stock reservations
                  and supplier orders remain disabled.
                </strong></p>
              </div>
            )}
          </div>


          {/* Local, authenticated evidence-entry ledger. */}
          <div style={{ marginTop: "24px", padding: "16px", border: "1px solid #ccc" }}>
            <h4>Record Supplier Import Evidence (Unverified)</h4>
            <p>
              Development only. Record facts reported by CJ, a carrier, or an operator.
              Entries are audit records, NOT independent verification, customs values,
              tax calculations or permission to pay. Do not paste API keys or tokens.
            </p>
            <div style={{ display: "grid", gap: "10px", maxWidth: "650px" }}>
              <label>
                Evidence type
                <select
                  value={evidenceForm.evidenceType}
                  disabled={Boolean(busy) || !currentlyValidated}
                  onChange={event => updateEvidenceForm("evidenceType", event.target.value)}
                  style={{ display: "block", width: "100%" }}
                >
                  <option value="goods_value_breakdown">Goods-only price breakdown</option>
                  <option value="consignment_grouping">Consignment/parcels grouping</option>
                  <option value="dispatch_country">Dispatch country</option>
                  <option value="warehouse_allocation">Warehouse allocation</option>
                  <option value="customs_origin">Customs country of origin</option>
                  <option value="hs_code">HS/commodity code</option>
                  <option value="importer_of_record">Importer of record</option>
                  <option value="delivery_terms">Delivery terms (DDP/DAP)</option>
                  <option value="border_charges_payer">Who pays border charges</option>
                  <option value="carrier_fees">Carrier clearance/handling charges</option>
                </select>
              </label>
              <label>
                Item (optional)
                <select
                  value={evidenceForm.variantId}
                  disabled={Boolean(busy) || !currentlyValidated}
                  onChange={event => updateEvidenceForm("variantId", event.target.value)}
                  style={{ display: "block", width: "100%" }}
                >
                  <option value="">Whole checkout / shipment</option>
                  {cjPreviewCart.map(item => (
                    <option key={item.variantId} value={String(item.variantId)}>
                      Variant {item.variantId}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Evidence source
                <select
                  value={evidenceForm.sourceKind}
                  disabled={Boolean(busy) || !currentlyValidated}
                  onChange={event => updateEvidenceForm("sourceKind", event.target.value)}
                  style={{ display: "block", width: "100%" }}
                >
                  <option value="cj_supplier_message">CJ supplier message</option>
                  <option value="cj_product_listing">CJ product listing</option>
                  <option value="carrier_document">Carrier document</option>
                  <option value="customs_broker_document">Customs broker document</option>
                  <option value="operator_note">Operator note (not supplier proof)</option>
                </select>
              </label>
              <label>
                Reported information (maximum 400 characters)
                <textarea
                  rows={3}
                  maxLength={400}
                  value={evidenceForm.evidenceValue}
                  disabled={Boolean(busy) || !currentlyValidated}
                  onChange={event => updateEvidenceForm("evidenceValue", event.target.value)}
                  style={{ display: "block", width: "100%" }}
                />
              </label>
              <label>
                Document link, CJ ticket ID or other source reference
                <input
                  type="text"
                  maxLength={300}
                  value={evidenceForm.sourceReference}
                  disabled={Boolean(busy) || !currentlyValidated}
                  onChange={event => updateEvidenceForm("sourceReference", event.target.value)}
                  style={{ display: "block", width: "100%" }}
                />
              </label>
              <label>
                Optional note (maximum 500 characters)
                <textarea
                  rows={2}
                  maxLength={500}
                  value={evidenceForm.note}
                  disabled={Boolean(busy) || !currentlyValidated}
                  onChange={event => updateEvidenceForm("note", event.target.value)}
                  style={{ display: "block", width: "100%" }}
                />
              </label>
              <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  disabled={Boolean(busy) || !currentlyValidated ||
                    !evidenceForm.evidenceValue.trim() ||
                    !evidenceForm.sourceReference.trim()}
                  onClick={recordImportEvidence}
                >
                  {busy === "evidence-add" ? "Recording..." : "Record Unverified Evidence"}
                </button>
                <button
                  type="button"
                  disabled={Boolean(busy) || !currentlyValidated}
                  onClick={loadImportEvidence}
                >
                  {busy === "evidence-load" ? "Loading..." : "Load Recorded Evidence"}
                </button>
              </div>
            </div>
            {evidenceResult && currentlyValidated &&
              evidenceResult.checkoutId === session.checkoutId &&
              evidenceResult.checkoutRevision === session.revision && (
              <div role="status" style={{ marginTop: "14px" }}>
                <p><strong>Unverified evidence entries:</strong>{" "}
                  {evidenceResult.evidenceCount}
                  {evidenceResult.partialList ? " (showing newest entry; load all to see others)" : ""}
                </p>
                {evidenceResult.records.length === 0 && <p>No evidence recorded yet.</p>}
                <ul>
                  {evidenceResult.records.map(record => (
                    <li key={record.id} style={{ marginBottom: "12px" }}>
                      <strong>{record.evidenceType}</strong> — {record.evidenceValue}
                      {" "}(source: {record.sourceKind}, ref: {record.sourceReference})
                      {record.variantId ? `, variant ${record.variantId}` : ""}
                      {record.note ? ` — ${record.note}` : ""}
                      <div>Recorded: {new Date(record.recordedAt).toLocaleString("en-GB")};
                        verification: <strong>unverified</strong></div>
                    </li>
                  ))}
                </ul>
                <p><strong>Entries never remove checkout, warehouse or tax blockers.</strong></p>
              </div>
            )}
          </div>

          {/* Authenticated, read-only evidence review — no new backend routes. */}
          <CJImportEvidenceReview
            key={`checkout-evidence:${session.checkoutId}:${session.revision}`}
            checkoutId={session.checkoutId}
            checkoutRevision={session.revision}
            checkoutToken={checkoutToken}
            enabled={currentlyValidated && Boolean(checkoutToken)}
            refreshSignal={evidenceResult?.records?.[0]?.id || ""}
          />

          {/* Permanent product/service evidence — always unverified. */}
          <CJProductEvidenceLibrary
            key={`permanent-evidence:${session.checkoutId}:${session.revision}`}
            checkoutId={session.checkoutId}
            checkoutRevision={session.revision}
            checkoutToken={checkoutToken}
            enabled={currentlyValidated && Boolean(checkoutToken)}
          />

          {/* Authenticated, read-only checkout price-integrity review. */}
          <CJCheckoutPriceReview
            key={`price-review:${session.checkoutId}:${session.revision}`}
            checkoutId={session.checkoutId}
            checkoutRevision={session.revision}
            checkoutToken={checkoutToken}
            enabled={currentlyValidated && Boolean(checkoutToken)}
          />

          {/* Read-only database payment reconciliation. */}
          <CJPaymentReconciliation
            key={`payment-reconciliation:${session.checkoutId}:${session.revision}`}
            checkoutId={session.checkoutId}
            checkoutRevision={session.revision}
            checkoutToken={checkoutToken}
            trustedAmountPence={session.amountPence}
            enabled={Boolean(checkoutToken) && !Boolean(busy)}
          />

          {/* NEW PAYMENT READINESS RESULTS */}

          {currentPaymentReadiness && (

            <div
              role="status"
              style={{
                marginTop: "20px",
                padding: "16px",
                backgroundColor: "#fff3cd",
                border: "1px solid #e5cc89",
                borderRadius: "6px"
              }}
            >

              <h4>CJ Payment Readiness</h4>

              <p>
                <strong>Ready for payment:</strong>{" "}
                No
              </p>

              <p>
                <strong>Stripe PaymentIntent created:</strong>{" "}
                No
              </p>

              <p>
                <strong>Supplier order created:</strong>{" "}
                No
              </p>

              <p>
                <strong>Checkout revision:</strong>{" "}
                {currentPaymentReadiness.checkoutRevision}
              </p>

              <p>
                <strong>Validated checkout amount:</strong>{" "}
                £{(
                  currentPaymentReadiness
                    .validatedSubtotalPence / 100
                ).toFixed(2)}
              </p>

              <p>
                <strong>Live warehouse check:</strong>{" "}
                {currentPaymentReadiness.warehouseEligibility.status === "checked"
                  ? "Completed"
                  : "Unavailable — checkout remains blocked"}
              </p>
              <p>
                <strong>CJ warehouse stock candidate:</strong>{" "}
                {currentPaymentReadiness.warehouseEligibility.warehouseStockCandidate
                  ? "Yes — not payment approval"
                  : "No"}
              </p>
              <p><strong>Inventory reserved:</strong> No</p>

              <p>
                <strong>UK retail-tax verification:</strong>{" "}
                {currentPaymentReadiness.ukRetailTax?.status === "unverified"
                  ? "Unverified — taxes not calculated"
                  : "Unavailable — checkout blocked"}
              </p>
              <p>
                <strong>Import/shipping assessment:</strong>{" "}
                {currentPaymentReadiness.importShippingAssessment?.status === "evidence_required"
                  ? "Evidence required — not approved"
                  : "Unavailable — checkout remains blocked"}
              </p>
              <h4>Payment Blockers</h4>

              <ul>
                {currentPaymentReadiness.blockers.map(
                  (blocker, index) => (

                    <li key={`${index}-${blocker}`}>
                      {blocker}
                    </li>

                  )
                )}
              </ul>

              <p>
                <strong>
                  CJ payments remain disabled.
                  No supplier order has been placed.
                </strong>
              </p>

            </div>

          )}

        </>

      )}


      {/* Loading status */}

      {busy && (

        <p role="status">
          Contacting the Yearbe backend.
          Please do not submit another request.
        </p>

      )}


      {/* API errors */}

      {error && (

        <p
          role="alert"
          style={{
            color: "#b00020",
            marginTop: "15px"
          }}
        >
          {error}
        </p>

      )}


      {/* Development safety notice */}

      <p
        style={{
          fontSize: "13px",
          color: "#555",
          marginTop: "15px"
        }}
      >
        Development testing only. The session token
        stays in browser memory and is discarded
        when this component is removed or the
        page is refreshed.
      </p>

    </div>

  );
}
