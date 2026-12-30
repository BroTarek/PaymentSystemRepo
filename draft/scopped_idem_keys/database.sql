-- Tracks every client request to prevent duplicate processing and enable crash recovery
CREATE TABLE idempotency_keys (
    key              UUID PRIMARY KEY,
    customer_id      UUID,
    request_path     VARCHAR(255) NOT NULL,
    request_params   JSONB,
    request_body_hashed VARCHAR(36),
    recovery_point   VARCHAR(50)  NOT NULL DEFAULT 'started', 
                     -- 'started' | 'payment_created' | 'stripe_called' | 'finished'
    response_body    JSONB,
    locked_at        TIMESTAMPTZ, -- Prevents concurrent execution of the same key
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()

    lock_token       UUID
);

-- Tracks the current state of each payment
CREATE TABLE payments (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key           UUID         NOT NULL UNIQUE REFERENCES idempotency_keys(key),
    customer_id               UUID         NOT NULL,
    merchant_id               UUID,
    order_id                  UUID         NOT NULL,
    amount                    BIGINT       NOT NULL CHECK (amount > 0), -- Stored in smallest unit (e.g., cents)
    currency                  CHAR(3)      NOT NULL DEFAULT 'usd',
    status                    VARCHAR(30)  NOT NULL DEFAULT 'created',
                              -- 'created' | 'pending' | 'authorized' | 'captured' | 'settled' | 'failed' | 'canceled'
    stripe_payment_intent_id  VARCHAR(255) UNIQUE,
    payment_method_type       VARCHAR(50),
    metadata                  JSONB        DEFAULT '{}'::jsonb,
    version                   INT          NOT NULL DEFAULT 1, -- Used for optimistic locking
    created_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Core lookup indexes
CREATE INDEX idx_payments_customer_id ON payments (customer_id);
CREATE INDEX idx_payments_merchant_id ON payments (merchant_id);

-- Partial index: only indexes active/non-terminal payments for faster reconciliation & stuck-payment checks
CREATE INDEX idx_payments_active_status
    ON payments (status)
    WHERE status NOT IN ('settled', 'failed', 'canceled', 'refunded');


-- 1. Drop old FK if payments references idempotency_keys(key)
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_idempotency_key_fkey;

-- 2. Scope idempotency_keys primary key to (customer_id, key)
ALTER TABLE idempotency_keys ALTER COLUMN key TYPE VARCHAR(255);
ALTER TABLE idempotency_keys ALTER COLUMN customer_id SET NOT NULL;
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_pkey;
ALTER TABLE idempotency_keys ADD PRIMARY KEY (customer_id, key);

-- 3. Scope payments unique constraint and FK to (customer_id, idempotency_key)
ALTER TABLE payments ALTER COLUMN idempotency_key TYPE VARCHAR(255);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_idempotency_key_key;
ALTER TABLE payments ADD UNIQUE (customer_id, idempotency_key);
ALTER TABLE payments
  ADD CONSTRAINT payments_customer_idempotency_fkey
  FOREIGN KEY (customer_id, idempotency_key)
  REFERENCES idempotency_keys (customer_id, key);
