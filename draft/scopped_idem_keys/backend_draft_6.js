import crypto from "crypto";

class LockLostError extends Error {
  constructor() {
    super("Lock lease expired and was reclaimed by another request");
    this.name = "LockLostError";
  }
}

router.post("/api/payments", async (req, res) => {
  const idempotency_key = req.get("Idempotency-Key");
  // Derive customer_id from auth middleware/JWT rather than trusting req.body
  const customer_id = req.user?.id;
  const { merchant_id, order_id, amount, currency } = req.body;

  if (!customer_id) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (!idempotency_key || !Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ error: "Invalid request or missing Idempotency-Key" });
  }

  const request_body_hash = hashingLibrary(req.body);
  const lock_token = crypto.randomUUID(); // Unique owner token for this request
  const stripeIdempotencyKey = `${customer_id}:${idempotency_key}`;
  let lockAcquired = false;

  const client = await db.connect();

  try {
    let recovery_point;

    // 1. Atomic insert-or-claim scoped to (customer_id, key)
    const insertRes = await client.query(
      `INSERT INTO idempotency_keys
         (key, request_path, request_params, customer_id, recovery_point, request_body_hash, locked_at, lock_token)
       VALUES ($1, $2, $3, $4, 'started', $5, NOW(), $6)
       ON CONFLICT (customer_id, key) DO NOTHING
       RETURNING recovery_point`,
      [idempotency_key, req.path, req.body, customer_id, request_body_hash, lock_token]
    );

    if (insertRes.rows.length > 0) {
      // This request won the race and owns the lock
      lockAcquired = true;
      recovery_point = insertRes.rows[0].recovery_point;
    } else {
      // Key already exists for this customer -> inspect state
      const existingRes = await client.query(
        `SELECT recovery_point, response_body, request_body_hash
         FROM idempotency_keys
         WHERE key = $1 AND customer_id = $2`,
        [idempotency_key, customer_id]
      );

      const row = existingRes.rows[0];

      if (row.request_body_hash !== request_body_hash) {
        return res.status(422).json({
          error: "Broken cache: same idempotency key sent with a different transaction",
        });
      }

      if (row.recovery_point === "finished") {
        return res.status(200).json(row.response_body);
      }

      // Atomically claim the lock only if unlocked or stale (> 2 min crash timeout)
      const claimRes = await client.query(
        `UPDATE idempotency_keys
         SET locked_at = NOW(), lock_token = $3, updated_at = NOW()
         WHERE key = $1
           AND customer_id = $2
           AND recovery_point <> 'finished'
           AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '2 minutes')
         RETURNING recovery_point`,
        [idempotency_key, customer_id, lock_token]
      );

      if (claimRes.rows.length === 0) {
        // Another request currently holds a valid lock (or just finished)
        return res.status(409).json({
          error: "The request is already sent and is being processed",
        });
      }

      lockAcquired = true;
      recovery_point = claimRes.rows[0].recovery_point;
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

      const idemRes = await client.query(
        `UPDATE idempotency_keys
         SET recovery_point = 'payment_created', updated_at = NOW()
         WHERE key = $1 AND customer_id = $2 AND lock_token = $3`,
        [idempotency_key, customer_id, lock_token]
      );
      if (idemRes.rowCount === 0) {
        lockAcquired = false;
        throw new LockLostError();
      }

      await client.query("COMMIT");
      recovery_point = "payment_created";
    } else {
      const p = await client.query(
        `SELECT id FROM payments WHERE idempotency_key = $1 AND customer_id = $2`,
        [idempotency_key, customer_id]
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
        { idempotencyKey: stripeIdempotencyKey }
      );
      client_secret = payment_intent.client_secret;

      await client.query("BEGIN");
      await client.query(
        `UPDATE payments
         SET stripe_payment_intent_id = $2, updated_at = NOW()
         WHERE id = $1 AND customer_id = $3`,
        [paymentId, payment_intent.id, customer_id]
      );

      const idemRes = await client.query(
        `UPDATE idempotency_keys
         SET recovery_point = 'stripe_called', updated_at = NOW()
         WHERE key = $1 AND customer_id = $2 AND lock_token = $3`,
        [idempotency_key, customer_id, lock_token]
      );
      if (idemRes.rowCount === 0) {
        lockAcquired = false;
        throw new LockLostError();
      }

      await client.query("COMMIT");
      recovery_point = "stripe_called";
    } else if (recovery_point === "stripe_called") {
      const p = await client.query(
        `SELECT stripe_payment_intent_id FROM payments WHERE id = $1 AND customer_id = $2`,
        [paymentId, customer_id]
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
      `UPDATE payments
       SET status = 'pending', updated_at = NOW()
       WHERE id = $1 AND customer_id = $2`,
      [paymentId, customer_id]
    );

    const idemRes = await client.query(
      `UPDATE idempotency_keys
       SET recovery_point = 'finished',
           response_body = $3,
           locked_at = NULL,
           lock_token = NULL,
           updated_at = NOW()
       WHERE key = $1 AND customer_id = $2 AND lock_token = $4`,
      [idempotency_key, customer_id, responsePayload, lock_token]
    );
    if (idemRes.rowCount === 0) {
      lockAcquired = false;
      throw new LockLostError();
    }

    await client.query("COMMIT");
    lockAcquired = false;

    return res.status(200).json(responsePayload);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});

    if (err instanceof LockLostError) {
      return res.status(409).json({
        error: "Request lease expired and was superseded by a retry",
      });
    }

    // Only release the lock if THIS request acquired it and still owns lock_token
    if (lockAcquired) {
      await client.query(
        `UPDATE idempotency_keys
         SET locked_at = NULL, lock_token = NULL, updated_at = NOW()
         WHERE key = $1 AND customer_id = $2 AND lock_token = $3`,
        [idempotency_key, customer_id, lock_token]
      ).catch(() => {});
    }

    console.error("Payment API error:", err);
    return res.status(502).json({ error: "Payment initialization failed" });
  } finally {
    client.release();
  }
});