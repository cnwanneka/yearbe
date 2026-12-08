import React from "react";
import { Link } from "react-router-dom";
import CJStripeSandboxCheckout from "./CJStripeSandboxCheckout";

// Local-only connection test; no CJ stock, catalogue or delivery quote required.
export default function CJStripeSandboxDiagnostic() {
  if (process.env.NODE_ENV !== "development") return null;

  return (
    <main style={{ maxWidth: 760, margin: "30px auto", padding: 20 }}>
      <h1>Yearbe CJ Stripe sandbox diagnostics</h1>
      <p>
        This page tests the Stripe connection independently of CJ warehouse
        stock. It does not approve any products for sale or enable checkout.
      </p>
      <CJStripeSandboxCheckout diagnostic />
      <p>
        The test must report a cancelled authorisation. No actual funds,
        Yearbe order or CJ supplier order should be created.
      </p>
      <p><Link to="/cj-catalogue">Back to CJ development catalogue</Link></p>
    </main>
  );
}
