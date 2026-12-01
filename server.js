
"use strict";

require("dotenv").config();

const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const nodemailer = require("nodemailer");

const cjCatalogue = require("./routes/cjCatalogue");
const cjPublicCatalogue = require("./routes/cjPublicCatalogue");
const cjPublicCheckoutReview = require("./routes/cjPublicCheckoutReview");
const cjFulfilmentPreparation = require("./routes/cjFulfilmentPreparation");
const cjCheckoutPriceReview = require("./routes/cjCheckoutPriceReviewRoutes");
const cjPaymentReconciliation = require("./routes/cjPaymentReconciliationRoutes");
const addressLookup = require("./routes/addressLookup");
const bedsheetPayment = require("./routes/bedsheetPayment");
const {
  handleCJTestWebhook
} = require("./routes/cjTestWebhook");

const app = express();
const port = 3001;

const corsOptions = {
  origin: [
    "http://localhost:3000",
    "https://yearbe.com"
  ],
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type"]
};

app.use(cors(corsOptions));

// Raw Stripe webhook must be registered before the JSON parser.
app.post(
  "/payment/webhook",
  express.raw({ type: "application/json" }),
  bedsheetPayment.handleWebhook
);

// CJ signature-only test webhook, unavailable in production.
if (
  process.env.NODE_ENV !== "production" &&
  process.env.YEARBE_CATALOGUE_PREVIEW === "1"
) {
  app.post(
    "/payment/cj-test-webhook",
    express.raw({ type: "application/json", limit: "100kb" }),
    handleCJTestWebhook
  );
}

app.use(bodyParser.json());

app.use("/api/addresses", addressLookup);
app.use("/payment", bedsheetPayment);

// Public CJ order planning (NEVER submits an order to CJ).
app.use("/api/public/cj/fulfilment", cjFulfilmentPreparation);

// Public CJ checkout REVIEW only. No payment or supplier-order endpoints.
app.use("/api/public/cj/checkout", cjPublicCheckoutReview);

// Public browse-only CJ catalogue and provisional freight quotations.
app.use("/api/public/cj", cjPublicCatalogue);

// CJ payment, shipping evidence and payment-reconciliation tools
// remain local-only and development-only.
if (
  process.env.NODE_ENV !== "production" &&
  process.env.YEARBE_CATALOGUE_PREVIEW === "1"
) {
  app.use(
    "/api/cj/checkout/price-review",
    cjCheckoutPriceReview
  );

  app.use(
    "/api/cj/checkout/payment-reconciliation",
    cjPaymentReconciliation
  );

  app.use("/api/cj", cjCatalogue);
}

// Existing email configuration.
const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_PASS
  }
});

const sendConfirmationEmail = (to, subject, text, html) => {
  const mailOptions = {
    from: process.env.GMAIL_USER,
    to,
    subject,
    text,
    html
  };

  transporter.sendMail(
    mailOptions,
    function (error, info) {
      if (error) {
        console.log("Error sending email:", error);
      } else {
        console.log("Email sent:", info.response);
      }
    }
  );
};

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
  console.log("Stripe webhook endpoint: /payment/webhook");
});
