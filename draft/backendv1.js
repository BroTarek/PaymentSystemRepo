router.post("/api/payments", async (req, res) => {
  const idempotencyKey = req.headers["idempotency-key"];
  const { amount, currency, customerId, orderId } = req.body;

  if (!idempotencyKey || !Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ error: "Invalid request" });
  }

  try {
    // PHASE 1: Ensure idempotency record exists (starts at 'started')
    await db.query(
      `INSERT INTO idempotency_keys (key, customer_id, request_path, request_params, recovery_point, locked_at)
       VALUES ($1, $2, $3, $4, 'started', NOW())
       ON CONFLICT (key) DO NOTHING`,
      [idempotencyKey, customerId, req.path, req.body]
    );

    const { rows } = await db.query(
      `SELECT recovery_point, response_body FROM idempotency_keys WHERE key = $1`,
      [idempotencyKey]
    );
    let recoveryPoint = rows[0].recovery_point;

    // Already completed -> return cached response immediately
    if (recoveryPoint === "finished") {
      return res.status(200).json(rows[0].response_body);
    }

    let paymentId;
    let clientSecret;

    // PHASE 2: 'started' -> 'payment_created'
    if (recoveryPoint === "started") {
      await db.query("BEGIN");
      const paymentRes = await db.query(
        `INSERT INTO payments (idempotency_key, customer_id, order_id, amount, currency, status)
         VALUES ($1, $2, $3, $4, $5, 'pending')
         RETURNING id`,
        [idempotencyKey, customerId, orderId, amount, currency]
      );
      paymentId = paymentRes.rows[0].id;

      await db.query(
        `UPDATE idempotency_keys SET recovery_point = 'payment_created', updated_at = NOW() WHERE key = $1`,
        [idempotencyKey]
      );
      await db.query("COMMIT");
      recoveryPoint = "payment_created";
    } else {
      // Resuming from a later phase: fetch the existing paymentId
      const existingPayment = await db.query(
        `SELECT id FROM payments WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      paymentId = existingPayment.rows[0].id;
    }

    // PHASE 3: 'payment_created' -> 'stripe_called'
    if (recoveryPoint === "payment_created") {
      // External network call happens OUTSIDE any DB transaction
      const paymentIntent = await stripe.paymentIntents.create(
        {
          amount,
          currency,
          automatic_payment_methods: { enabled: true },
          metadata: { paymentId, orderId },
        },
        { idempotencyKey }
      );
      clientSecret = paymentIntent.client_secret;

      await db.query("BEGIN");
      await db.query(
        `UPDATE payments SET stripe_payment_intent_id = $1, updated_at = NOW() WHERE id = $2`,
        [paymentIntent.id, paymentId]
      );
      await db.query(
        `UPDATE idempotency_keys SET recovery_point = 'stripe_called', updated_at = NOW() WHERE key = $1`,
        [idempotencyKey]
      );
      await db.query("COMMIT");
      recoveryPoint = "stripe_called";
    } else if (recoveryPoint === "stripe_called") {
      // Crashed right after Stripe succeeded: retrieve the existing intent's client_secret
      const p = await db.query(
        `SELECT stripe_payment_intent_id FROM payments WHERE id = $1`,
        [paymentId]
      );
      const intent = await stripe.paymentIntents.retrieve(p.rows[0].stripe_payment_intent_id);
      clientSecret = intent.client_secret;
    }

    // PHASE 4: 'stripe_called' -> 'finished'
    const responsePayload = { paymentId, clientSecret, status: "pending" };

    await db.query(
      `UPDATE idempotency_keys
       SET recovery_point = 'finished', response_body = $2, locked_at = NULL, updated_at = NOW()
       WHERE key = $1`,
      [idempotencyKey, responsePayload]
    );

    return res.status(200).json(responsePayload);
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    console.error("Payment API error:", err);
    return res.status(502).json({ error: "Payment initialization failed" });
  }
});
