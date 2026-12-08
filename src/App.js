
import React from "react";
import { BrowserRouter as Router, Routes, Route } from "react-router-dom";
import Header from "./components/Header";
import Home from "./components/Home";
import About from "./components/About";
import Contact from "./components/Contact";
import ReturnPolicy from "./components/ReturnPolicy";
import Footer from "./components/Footer";
import BasketPage from "./components/BasketPage";
import CheckoutPage from "./components/CheckoutPage";
import BedsheetFreeDeliverySummary from "./components/BedsheetFreeDeliverySummary";
import { Elements } from "@stripe/react-stripe-js";
import { loadStripe } from "@stripe/stripe-js";
import PaymentPage from "./components/PaymentPage";
import PaymentSuccess from "./components/PaymentSuccess";
import "./App.css";
import { CartProvider } from "./components/CartContext";
import SingleBedsheetDetail from "./components/SingleBedsheetDetail";
import DoubleBedsheetDetail from "./components/DoubleBedsheetDetail";
import CJCatalogue from "./components/CJCatalogue";
import CJProductDetail from "./components/CJProductDetail";
import CJPublicCatalogue from "./components/CJPublicCatalogue";
import CJPublicProductDetail from "./components/CJPublicProductDetail";
import CJPublicBasket from "./components/CJPublicBasket";
import CJStripeSandboxDiagnostic from "./components/CJStripeSandboxDiagnostic";

const stripeKey = process.env.REACT_APP_STRIPE_KEY;
const stripePromise = stripeKey ? loadStripe(stripeKey) : null;

function App() {
  return (
    <CartProvider>
      <Router>
        <div className="app-container">
          <Header />
          <div className="content-wrap">
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/double-bedsheet" element={<DoubleBedsheetDetail />} />
              <Route path="/single-bedsheet" element={<SingleBedsheetDetail />} />
              <Route path="/about" element={<About />} />
              <Route path="/contact" element={<Contact />} />

              {/* Public browse-only CJ shop: no quote or checkout actions. */}
              <Route path="/shop" element={<CJPublicCatalogue />} />
              <Route path="/shop/:id" element={<CJPublicProductDetail />} />
              <Route path="/shop/basket" element={<CJPublicBasket />} />

              {/* Existing private/local CJ development workflow unchanged. */}
              {process.env.NODE_ENV === "development" && (
                <>
                  <Route path="/cj-stripe-test" element={<CJStripeSandboxDiagnostic />} />
                  <Route path="/cj-catalogue" element={<CJCatalogue />} />
                  <Route path="/cj-catalogue/:id" element={<CJProductDetail />} />
                </>
              )}

              <Route path="/returns" element={<ReturnPolicy />} />
              <Route path="/returnpolicy" element={<ReturnPolicy />} />

              <Route
                path="/basket"
                element={
                  <>
                    <BasketPage />
                    <BedsheetFreeDeliverySummary stage="basket" />
                  </>
                }
              />
              <Route
                path="/checkout"
                element={
                  <>
                    <BedsheetFreeDeliverySummary stage="checkout" />
                    <CheckoutPage />
                  </>
                }
              />
              <Route
                path="/payment"
                element={
                  stripePromise ? (
                    <Elements stripe={stripePromise}>
                      <PaymentPage />
                    </Elements>
                  ) : (
                    <div style={{ padding: 24 }}>
                      <h2>Payment temporarily unavailable</h2>
                      <p>
                        Stripe key not configured. Set <code>REACT_APP_STRIPE_KEY</code>
                        {" "}in your .env file and restart the development server.
                      </p>
                    </div>
                  )
                }
              />
              <Route path="/confirmation" element={<PaymentSuccess />} />
            </Routes>
          </div>
          <Footer />
        </div>
      </Router>
    </CartProvider>
  );
}

export default App;
