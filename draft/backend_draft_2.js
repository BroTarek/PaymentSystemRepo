router.post("/api/payments", async (req, res) => {
  let idempotency_key = req.get("Idempotency-Key");
  if (!idempotency_key)
    return res
      .status(404)
      .json({ messsge: "idempotency key is missing in header" });
  let request_body_hash = hashingLibrary(req.body);
  let { customer_id, merchant_id, order_id, amount, currency } = req.body;

  //check if the idempotency key pre-exists
  //if (yes)
  //     is the request body the same?
  //                             if yes => it is being processed
  //                             if no  => the cache is sneding the same idempotency key with different trnsactions

  //the if yes flow is supposed to block any transactionn that retries it when the transaction is be processed
  // instead of checking if both req body hash equals the stored one in the database  , check the timestamb

  // if the retries transaction has already finished do not retry it and terminate
  let existingRes = await db.query(
    `select request_body_hash, response_body, recovery_point,locked_at,  from idempotency_key where key=$1`,
    [idempotency_key],
  ); // returns { rows: [...] }
  let previousRes = existingRes.rows[0]; //[   ]
  if (previousRes.length > 0) {
    if (previousRes.locked_at) return res.send("still under processig");
    if (previousRes.request_body_hash !== request_body_hash)
      return res.send("idempotency key is snet with different transactions");
    if (previousRes.recovery_point === "finished")
      return res.send("transaction is performed");
  }
  let recovery_point; //after each update in the idempotency_key in db we update the recovery point so if a crush happened we know where to resume

  //insert into idempotency_key table the information from request
  //why do not we insert in the payment table first? because if the system crashes we will look first in the idempotency table and if not found we will triger a double payment
  await db.query(
    `insert into idempotency_key (key, request_path, request_params, customer_id, recovery_point, request_body_hash, locked_at)
        VALUES ($1,$2,$3,$4,'started',$5,NOW())
        ON CONFLICT (key) DO NOTHING `,
    [idempotency_key, req.path, req.body, customer_id, request_body_hashed],
  );
  recovery_point = "started";

  let paymentId;
  //guard—retrying a crashed request would try to insert a duplicate payment row.
  if (recovery_point === "started") {
    await db.query("BEGIN");
    await db.query(
      `UPDATE idempotency_keys SET recovery_point = 'payment_created', updated_at = NOW() WHERE key = $1`,
      [idempotency_key],
    );
    paymentId = await client.query(
      `INSERT INTO payments (idempotency_key, customer_id, merchant_id, order_id, amount, currency, status,created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'created',NOW())
     RETURNING id`,
      [idempotency_key, customer_id, merchant_id, order_id, amount, currency],
    ).row[0].id;

    await db.query("COMMIT");
    recovery_point = "payment_created";
  }

  if(recovery_point==='payment_created'){
     let payment_intent= await stripe.paymentIntents.create(
        {
          amount,
          currency,
          automatic_payment_methods: { enabled: true },
          metadata: { paymentId, orderId },
        },
        { idempotencyKey }
      );
    let client_secret=payment_intent.client_secret;
    await db.query("Begin")
    await db.query(`update idempotency_key SET recovery_point='stripe_called' updated_at = NOW() where key=$1`,
        [idempotency_key]
    )
    await db.query(`update payemnt SET stripe_payment_intent_id=$2 updated_at = NOW() where idempotency_key=$1`,[idempotency_key,payment_intent.id]);
    await db.query("COMMIT")
    
  }else if (recovery_point==='stripe_called'){
   let PreviousPaymentIntentRow=await db.query(
    `select stripe_payment_intent_id from payment where id=$1`,
    [paymentId],
  );
  let existingIntent=await stripe.paymentIntents.retrieve(PreviousPaymentIntentRow.rows[0].stripe_payment_intent_id)
  client_secret=existingIntent.client_secret;
  }

    let responsePayload={client_secret,status:"pending",paymentId}
    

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


return res.status(200).json({
  message: "Payment is forwarded to Stripe correctly",
  payload: responsePayload,
});

});
