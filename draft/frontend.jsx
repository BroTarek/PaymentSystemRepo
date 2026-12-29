import { useState, useRef } from "react";
import { useStripe, useElements, PaymentElement } from "@stripe/react-stripe-js";

export function CheckoutForm({ orderId, customerId, amountInCents }) {
  const stripe = useStripe();
  const elements = useElements();
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);

  // Generate one idempotency key per checkout attempt (survives double-clicks/retries)
  const idempotencyKeyRef = useRef(crypto.randomUUID());

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!stripe || !elements) return;

    setLoading(true);
    setErrorMessage(null);

    try {
      // 1. Validate card fields inside Stripe's iframe first
      const { error: submitError } = await elements.submit();
      if (submitError) {
        setErrorMessage(submitError.message);
        setLoading(false);
        return;
      }

      // 2. Call our Payment API to create the PaymentIntent
      const res = await fetch("/api/payments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKeyRef.current,
        },
        body: JSON.stringify({
          orderId,
          customerId,
          amount: amountInCents,
          currency: "usd",
        }),
      });

      const { clientSecret, error: apiError } = await res.json();
      if (!res.ok) throw new Error(apiError || "Could not start payment");

      // 3. Complete payment directly with Stripe (handles card submission & 3D Secure)
      const { error: confirmError } = await stripe.confirmPayment({
        elements,
        clientSecret,
        confirmParams: {
          return_url: `${window.location.origin}/order-confirmation`,
        },
      });

      if (confirmError) {
        setErrorMessage(confirmError.message);
      }
    } catch (err) {
      setErrorMessage(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <PaymentElement />
      {errorMessage && <p className="error">{errorMessage}</p>}
      <button type="submit" disabled={!stripe || loading}>
        {loading ? "Processing..." : "Pay Now"}
      </button>
    </form>
  );
}
