import crypto from "crypto";

const CHECKOUT_TTL_MINUTES = 30;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAID_STATUSES = ["authorized", "captured", "settled", "refunded"];
const CANCELABLE_STRIPE_STATUSES = [
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
];

class LockLostError extends Error {
  constructor() {
    super("Lock lease expired and was reclaimed by another request");
    this.name = "LockLostError";
  }
}

// Checks out a DB connection strictly for one short SQL transaction
async function withTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// --- 1. CREATE PAYMENT ---
router.post("/api/payments", async (req, res) => {
  const idempotency_key = req.get("Idempotency-Key");
  const customer_id = req.user?.id;
  const order_id = req.body?.order_id;

  if (!customer_id) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (!idempotency_key || idempotency_key.length > 255) {
    return res.status(400).json({ error: "Missing or invalid Idempotency-Key" });
  }

  if (!order_id || !UUID_RE.test(order_id)) {
    return res.status(400).json({ error: "Invalid or missing order_id" });
  }

  const lock_token = crypto.randomUUID();
  const stripeIdempotencyKey = `${customer_id}:${idempotency_key}`;
  let lockAcquired = false;

  try {
    // 0. Validate order ownership and pull authoritative amount/currency/merchant
    const orderRes = await db.query(
      `SELECT id, customer_id, merchant_id, amount, currency, status
       FROM orders
       WHERE id = $1 AND customer_id = $2`,
      [order_id, customer_id]
    );

    const order = orderRes.rows[0];
    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    if (["paid", "completed"].includes(order.status)) {
      return res.status(409).json({
        code: "ORDER_ALREADY_PAID",
        error: "This order has already been paid.",
      });
    }

    if (order.status === "canceled") {
      return res.status(409).json({
        code: "ORDER_CANCELED",
        error: "This order has been canceled.",
      });
    }

    // pg returns BIGINT columns as strings
    const amount = Number(order.amount);
    const currency = order.currency;
    const merchant_id = order.merchant_id;

    if (!Number.isSafeInteger(amount) || amount <= 0 || !currency) {
      return res.status(400).json({ error: "Order has invalid payment amount or currency" });
    }

    // Hash canonical authoritative fields (avoid raw key-order drift)
    const request_body_hash = hashingLibrary({
      customer_id,
      merchant_id,
      order_id,
      amount,
      currency,
    });

    let recovery_point;

    // 1. Atomic insert-or-claim scoped to (customer_id, key)
    const insertRes = await db.query(
      `INSERT INTO idempotency_keys
         (key, request_path, request_params, customer_id, recovery_point, request_body_hash, locked_at, lock_token)
       VALUES ($1, $2, $3, $4, 'started', $5, NOW(), $6)
       ON CONFLICT (customer_id, key) DO NOTHING
       RETURNING recovery_point`,
      [idempotency_key, req.path, req.body, customer_id, request_body_hash, lock_token]
    );

    if (insertRes.rows.length > 0) {
      lockAcquired = true;
      recovery_point = insertRes.rows[0].recovery_point;
    } else {
      const existingRes = await db.query(
        `SELECT recovery_point, response_body, request_body_hash
         FROM idempotency_keys
         WHERE key = $1 AND customer_id = $2`,
        [idempotency_key, customer_id]
      );

      const row = existingRes.rows[0];
      if (!row) {
        // Rare race: another request with the same key hit 23505 and deleted its 'started' row
        return res.status(409).json({
          code: "IDEMPOTENCY_KEY_RELEASED",
          error: "Previous attempt was cleared. Please retry.",
        });
      }

      if (row.request_body_hash !== request_body_hash) {
        return res.status(422).json({
          error: "Broken cache: same idempotency key sent with a different transaction",
        });
      }

      if (row.recovery_point === "finished") {
        return res.status(200).json(row.response_body);
      }

      // Atomically claim the lock only if unlocked or stale (> 2 min crash timeout)
      const claimRes = await db.query(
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
      paymentId = await withTransaction(async (client) => {
        const paymentRes = await client.query(
          `INSERT INTO payments
             (idempotency_key, customer_id, merchant_id, order_id, amount, currency, status, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'created', NOW() + make_interval(mins => $7))
           RETURNING id`,
          [
            idempotency_key,
            customer_id,
            merchant_id,
            order_id,
            amount,
            currency,
            CHECKOUT_TTL_MINUTES,
          ]
        );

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

        return paymentRes.rows[0].id;
      });

      recovery_point = "payment_created";
    } else {
      const p = await db.query(
        `SELECT id FROM payments WHERE idempotency_key = $1 AND customer_id = $2`,
        [idempotency_key, customer_id]
      );
      paymentId = p.rows[0].id;
    }

    // 3. Phase 'payment_created' -> 'stripe_called' (Stripe call runs OUTSIDE any DB transaction)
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

      await withTransaction(async (client) => {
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
      });

      recovery_point = "stripe_called";
    } else if (recovery_point === "stripe_called") {
      const p = await db.query(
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

    await withTransaction(async (client) => {
      // Guard with status = 'created' so a retry never overwrites a webhook's update
      await client.query(
        `UPDATE payments
         SET status = 'pending', updated_at = NOW()
         WHERE id = $1 AND customer_id = $2 AND status = 'created'`,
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
    });

    lockAcquired = false;
    return res.status(200).json(responsePayload);
  } catch (err) {
    if (err instanceof LockLostError) {
      return res.status(409).json({
        error: "Request lease expired and was superseded by a retry",
      });
    }

    // Handle concurrent duplicate payment attempt for the same order_id
    if (err.code === "23505" && err.constraint === "uniq_payments_active_order") {
      if (lockAcquired) {
        await db.query(
          `DELETE FROM idempotency_keys
           WHERE key = $1
             AND customer_id = $2
             AND lock_token = $3
             AND recovery_point = 'started'`,
          [idempotency_key, customer_id, lock_token]
        ).catch(() => {});
        lockAcquired = false;
      }

      const activeRes = await db.query(
        `SELECT id, status
         FROM payments
         WHERE order_id = $1
           AND customer_id = $2
           AND status NOT IN ('failed', 'canceled')
         LIMIT 1`,
        [order_id, customer_id]
      ).catch(() => ({ rows: [] }));

      const active = activeRes.rows[0];
      if (!active) {
        return res.status(409).json({
          code: "ORDER_PAYMENT_STATE_CHANGED",
          error: "Payment state changed. Please retry.",
        });
      }

      const isPaid = PAID_STATUSES.includes(active.status);
      return res.status(409).json({
        code: isPaid ? "ORDER_ALREADY_PAID" : "ORDER_PAYMENT_IN_PROGRESS",
        error: isPaid
          ? "This order has already been paid."
          : "A payment for this order is already in progress.",
        paymentId: active.id,
        status: active.status,
      });
    }

    // Release the lock only if THIS request acquired it and still owns lock_token
    if (lockAcquired) {
      await db.query(
        `UPDATE idempotency_keys
         SET locked_at = NULL, lock_token = NULL, updated_at = NOW()
         WHERE key = $1 AND customer_id = $2 AND lock_token = $3`,
        [idempotency_key, customer_id, lock_token]
      ).catch(() => {});
    }

    console.error("Payment API error:", err);
    return res.status(502).json({ error: "Payment initialization failed" });
  }
});

// --- 2. CANCEL ABANDONED PAYMENT (FREES uniq_payments_active_order) ---
router.post("/api/payments/:id/cancel", async (req, res) => {
  const customer_id = req.user?.id;
  const paymentId = req.params.id;

  if (!customer_id) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (!paymentId || !UUID_RE.test(paymentId)) {
    return res.status(400).json({ error: "Invalid payment ID" });
  }

  try {
    const paymentRes = await db.query(
      `SELECT p.id, p.status, p.stripe_payment_intent_id,
              COALESCE(
                k.recovery_point <> 'finished'
                AND k.locked_at >= NOW() - INTERVAL '2 minutes',
                FALSE
              ) AS is_lock_active
       FROM payments p
       LEFT JOIN idempotency_keys k
         ON k.customer_id = p.customer_id AND k.key = p.idempotency_key
       WHERE p.id = $1 AND p.customer_id = $2`,
      [paymentId, customer_id]
    );

    const payment = paymentRes.rows[0];
    if (!payment) {
      return res.status(404).json({ error: "Payment not found" });
    }

    if (["canceled", "failed"].includes(payment.status)) {
      return res.status(200).json({ paymentId: payment.id, status: payment.status });
    }

    if (!["created", "pending"].includes(payment.status)) {
      return res.status(409).json({
        code: "PAYMENT_NOT_CANCELABLE",
        error: "This payment can no longer be canceled.",
        paymentId: payment.id,
        status: payment.status,
      });
    }

    // Do not blindly cancel when Stripe status is unknown or initialization is still running
    if (!payment.stripe_payment_intent_id) {
      return res.status(409).json({
        code: payment.is_lock_active
          ? "PAYMENT_INITIALIZATION_IN_PROGRESS"
          : "PAYMENT_STATE_UNKNOWN",
        error: payment.is_lock_active
          ? "Payment is still initializing. Please try again in a moment."
          : "Payment status could not be verified yet. Please wait for reconciliation.",
        paymentId: payment.id,
        status: payment.status,
      });
    }

    // Verify real state with Stripe OUTSIDE any DB transaction
    const intent = await stripe.paymentIntents.retrieve(
      payment.stripe_payment_intent_id
    );

    if (intent.status === "processing") {
      return res.status(409).json({
        code: "PAYMENT_PROCESSING",
        error: "Payment is currently processing and cannot be canceled.",
        paymentId: payment.id,
        status: payment.status,
      });
    }

    if (["requires_capture", "succeeded"].includes(intent.status)) {
      return res.status(409).json({
        code: "ORDER_ALREADY_PAID",
        error: "This payment has already been authorized or completed.",
        paymentId: payment.id,
        status: payment.status,
      });
    }

    if (CANCELABLE_STRIPE_STATUSES.includes(intent.status)) {
      try {
        await stripe.paymentIntents.cancel(
          intent.id,
          {},
          { idempotencyKey: `cancel:${payment.id}` }
        );
      } catch (cancelErr) {
        if (cancelErr.code === "payment_intent_unexpected_state") {
          return res.status(409).json({
            code: "PAYMENT_STATE_CHANGED",
            error: "Payment state changed on Stripe. Please refresh and check status.",
            paymentId: payment.id,
          });
        }
        throw cancelErr;
      }
    } else if (intent.status !== "canceled") {
      return res.status(409).json({
        code: "PAYMENT_STATE_UNKNOWN",
        error: "Payment cannot be safely canceled in its current state.",
        paymentId: payment.id,
      });
    }

    const updateRes = await db.query(
      `UPDATE payments
       SET status = 'canceled', version = version + 1, updated_at = NOW()
       WHERE id = $1
         AND customer_id = $2
         AND status IN ('created', 'pending')
       RETURNING id, status`,
      [payment.id, customer_id]
    );

    if (updateRes.rowCount === 0) {
      const currentRes = await db.query(
        `SELECT id, status FROM payments WHERE id = $1 AND customer_id = $2`,
        [payment.id, customer_id]
      );
      const current = currentRes.rows[0];
      const alreadyStopped = ["canceled", "failed"].includes(current?.status);
      return res.status(alreadyStopped ? 200 : 409).json({
        paymentId: current?.id ?? payment.id,
        status: current?.status,
        ...(alreadyStopped ? {} : { code: "PAYMENT_STATE_CHANGED" }),
      });
    }

    return res.status(200).json({
      paymentId: updateRes.rows[0].id,
      status: updateRes.rows[0].status,
    });
  } catch (err) {
    console.error("Cancel payment API error:", err);
    return res.status(502).json({ error: "Could not cancel payment" });
  }
});

// --- 3. BACKGROUND EXPIRY SWEEPER (CALL FROM CRON / WORKER) ---
export async function expireAbandonedPayments() {
  const { rows } = await db.query(
    `SELECT id, customer_id, stripe_payment_intent_id
     FROM payments
     WHERE status IN ('created', 'pending')
       AND expires_at IS NOT NULL
       AND expires_at < NOW()
     ORDER BY expires_at ASC
     LIMIT 50`
  );

  for (const payment of rows) {
    try {
      if (!payment.stripe_payment_intent_id) {
        // Possible crash during Phase 3 before saving intent ID -> leave for reconciliation
        console.warn("Expired payment missing stripe_payment_intent_id", {
          paymentId: payment.id,
        });
        continue;
      }

      const intent = await stripe.paymentIntents.retrieve(
        payment.stripe_payment_intent_id
      );

      if (["requires_capture", "succeeded"].includes(intent.status)) {
        // Late success after expiry: do NOT cancel; let webhook/reconciliation fulfill or refund
        console.warn("Late success detected on expired payment", {
          paymentId: payment.id,
          stripeStatus: intent.status,
        });
        continue;
      }

      if (intent.status === "processing") {
        continue;
      }

      if (CANCELABLE_STRIPE_STATUSES.includes(intent.status)) {
        try {
          await stripe.paymentIntents.cancel(
            intent.id,
            {},
            { idempotencyKey: `expire-cancel:${payment.id}` }
          );
        } catch (cancelErr) {
          if (cancelErr.code === "payment_intent_unexpected_state") {
            continue;
          }
          throw cancelErr;
        }
      } else if (intent.status !== "canceled") {
        continue;
      }

      await db.query(
        `UPDATE payments
         SET status = 'canceled', version = version + 1, updated_at = NOW()
         WHERE id = $1
           AND customer_id = $2
           AND status IN ('created', 'pending')`,
        [payment.id, payment.customer_id]
      );
    } catch (err) {
      console.error("Failed to expire payment", {
        paymentId: payment.id,
        error: err.message,
      });
    }
  }
}