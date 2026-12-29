router.post("/api/payments", async (req, res) => {
    let idempotency_key=req["Idempotency key"];
    
    /*
    if the idempotency key pre exists with the same request , this is a double payment and should be rejected with "the request is already sent and is being processed"
    if the idempotency key exists but with a different request hash it should also be rejected , this indicates a broken cache sending the same key with different transactions

    so in both cases we should check if there is a pre-existing one before inserting a new one

    */

    let request_body_hash=hashingLibrary(req.body);
    let {customer_id,merchant_id,order_id,amount,currency}=req.body
    let preExistingIdempotencyKeyRow=await db.query(`select * from idempotency_key where request_body_hash=$1`,[idempotency_key])
    if (preExistingIdempotencyKeyRow[4]===request_body_hash){
       return res.send("the request is already sent and is being processed");
    }else if(preExistingIdempotencyKeyRow.length>0){
        return res.send("broken cache sending the same key with different transactions");
    }
    /*if the idempotency key does not exists start a new transaction */
const [recovery_point,response_body]=await db.query(`select recovery_point,response_body from idempotency_key where key=$1 `,[idempotency_key]);

    if (recovery_point==='finished'){
        return res.send('the payment is being processed by strpe');
    }
    await db.query(`insert key=$1,request_path=$2,request_params=$3,customer_id=$4,recovery_point='started',request_body_hash=$5`,
        [idempotency_key,req.path,req.params,req.body[customer_id],req.body[created_at],request_body_hash]
    )
    let paymentId;
    await db.query("BEGIN");
    await db.query(`update idempotency_key SET recovery_point='payment_created' where key=$1`,
        [idempotency_key]
    )
    paymentId=await db.query(`insert into payment idempotency_key,customer_id,merchant_id,order_id,amount,currency,status`,[idempotency_key,'273','098765432',1234567890,5000,'EGY','created'])
    await db.query("COMMIT");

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
    
    let responsePayload={client_secret,status:"pending",paymentId}

    await db.query("BEGIN");
    
    await db.query(`update idempotency_key SET recovery_point='finished' where key=$1`,[idempotency_key])
    await db.query(`update payment set status='pending'`);
    
    await db.query("COMMIT");

    return res.send(200).json({
        messsge:"payment is forwaded to stripe correctly",
        payload:responsePayload
    })
})