router.post("/api/payments", async (req, res) => {
  const idempotency_key = req.get("Idempotency-Key");
  const { customer_id, merchant_id, order_id, amount, currency } = req.body;

  if (!idempotency_key || !Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ error: "Invalid request or missing Idempotency-Key" });
  }

  const request_body_hash = hashingLibrary(req.body);
  const client = await db.connect();

  try {
    // 1. Check existing idempotency key (hash check + replay + lock check)
    const existingRes = await client.query(
      `SELECT recovery_point, response_body, request_body_hash, locked_at
       FROM idempotency_keys WHERE key = $1`,
      [idempotency_key]
    );

    let recovery_point;

    if (existingRes.rows.length > 0) {
      const row = existingRes.rows[0];

      if (row.request_body_hash !== request_body_hash) {
        return res.status(422).json({
          error: "Broken cache: same idempotency key sent with a different transaction",
        });
      }
      if (row.recovery_point === "finished") {
        return res.status(200).json(row.response_body);
      }
      if (row.locked_at) {// when we finish we set locked at to null , so if it is not null , it is still under work
        return res.status(409).json({
          error: "The request is already sent and is being processed",
        });
      }

      // Re-acquire lock to resume from where a previous attempt crashed
      await client.query(
        `UPDATE idempotency_keys SET locked_at = NOW(), updated_at = NOW() WHERE key = $1`,
        [idempotency_key]
      );
      recovery_point = row.recovery_point;
    } else {
      await client.query(
        `INSERT INTO idempotency_keys
           (key, request_path, request_params, customer_id, recovery_point, request_body_hash, locked_at)
         VALUES ($1, $2, $3, $4, 'started', $5, NOW())`,
        [idempotency_key, req.path, req.body, customer_id, request_body_hash]
      );
      recovery_point = "started";
    }

    // 2. Phase 'started' -> 'payment_created'
    let paymentId;
    if (recovery_point === "started") {
      await client.query("BEGIN");
      const paymentRes = await client.query(
        `INSERT INTO payments (idempotency_key, customer_id, merchant_id, order_id, amount, currency, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'created')
         RETURNING id`,
        [idempotency_key, customer_id, merchant_id, order_id, amount, currency]
      );
      paymentId = paymentRes.rows[0].id;

      await client.query(
        `UPDATE idempotency_keys SET recovery_point = 'payment_created', updated_at = NOW() WHERE key = $1`,
        [idempotency_key]
      );
      await client.query("COMMIT");
      recovery_point = "payment_created";
    } else {
      const p = await client.query(
        `SELECT id FROM payments WHERE idempotency_key = $1`,
        [idempotency_key]
      );
      paymentId = p.rows[0].id;
    }

    // 3. Phase 'payment_created' -> 'stripe_called'
    let client_secret;
    if (recovery_point === "payment_created") {
      const payment_intent = await stripe.paymentIntents.create(
        {
          amount,
          currency,
          automatic_payment_methods: { enabled: true },
          metadata: { paymentId, orderId: order_id },
        },
        { idempotencyKey: idempotency_key }
      );
      client_secret = payment_intent.client_secret;

      await client.query("BEGIN");
      await client.query(
        `UPDATE payments SET stripe_payment_intent_id = $2, updated_at = NOW() WHERE id = $1`,
        [paymentId, payment_intent.id]
      );
      await client.query(
        `UPDATE idempotency_keys SET recovery_point = 'stripe_called', updated_at = NOW() WHERE key = $1`,
        [idempotency_key]
      );
      await client.query("COMMIT");
      recovery_point = "stripe_called";
    } else if (recovery_point === "stripe_called") {
      const p = await client.query(
        `SELECT stripe_payment_intent_id FROM payments WHERE id = $1`,
        [paymentId]
      );
      const existingIntent = await stripe.paymentIntents.retrieve(
        p.rows[0].stripe_payment_intent_id
      );
      client_secret = existingIntent.client_secret;
    }

    // 4. Phase 'stripe_called' -> 'finished'
    const responsePayload = {
      message: "Payment is forwarded to Stripe correctly",
      payload: { client_secret, status: "pending", paymentId },
    };

    await client.query("BEGIN");
    await client.query(
      `UPDATE payments SET status = 'pending', updated_at = NOW() WHERE id = $1`,
      [paymentId]
    );
    await client.query(
      `UPDATE idempotency_keys
       SET recovery_point = 'finished', response_body = $2, locked_at = NULL, updated_at = NOW()
       WHERE key = $1`,
      [idempotency_key, responsePayload]
    );
    await client.query("COMMIT");

    return res.status(200).json(responsePayload);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    await client.query(
      `UPDATE idempotency_keys SET locked_at = NULL WHERE key = $1`,
      [idempotency_key]
    ).catch(() => {});
    console.error("Payment API error:", err);
    return res.status(502).json({ error: "Payment initialization failed" });
  } finally {
    client.release();
  }
});
