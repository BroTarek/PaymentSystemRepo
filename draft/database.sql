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
    -- lock_token UUID
);

-- Core lookup indexes
CREATE INDEX idx_payments_customer_id ON payments (customer_id);
CREATE INDEX idx_payments_merchant_id ON payments (merchant_id);

-- Partial index: only indexes active/non-terminal payments for faster reconciliation & stuck-payment checks
CREATE INDEX idx_payments_active_status
    ON payments (status)
    WHERE status NOT IN ('settled', 'failed', 'canceled', 'refunded');
