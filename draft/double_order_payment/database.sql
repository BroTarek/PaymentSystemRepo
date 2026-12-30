-- Tracks every client request to prevent duplicate processing and enable crash recovery
CREATE TABLE idempotency_keys (
    customer_id        UUID         NOT NULL,
    key                VARCHAR(255) NOT NULL,
    request_path       VARCHAR(255) NOT NULL,
    request_params     JSONB,
    request_body_hash  VARCHAR(64),
    recovery_point     VARCHAR(50)  NOT NULL DEFAULT 'started',
                       -- 'started' | 'payment_created' | 'stripe_called' | 'finished'
    response_body      JSONB,
    locked_at          TIMESTAMPTZ, -- Prevents concurrent execution of the same key
    lock_token         UUID,        -- Identifies the request that currently owns the lock
    created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (customer_id, key)
);

-- Tracks the current state of each payment
CREATE TABLE payments (
    id                        UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key           VARCHAR(255) NOT NULL,
    customer_id               UUID         NOT NULL,
    merchant_id               UUID,
    order_id                  UUID         NOT NULL,
    amount                    BIGINT       NOT NULL CHECK (amount > 0), -- Smallest unit (e.g., cents)
    currency                  CHAR(3)      NOT NULL DEFAULT 'usd',
    status                    VARCHAR(30)  NOT NULL DEFAULT 'created',
                              -- 'created' | 'pending' | 'authorized' | 'captured' | 'settled' | 'failed' | 'canceled' | 'refunded'
    stripe_payment_intent_id  VARCHAR(255) UNIQUE,
    payment_method_type       VARCHAR(50),
    metadata                  JSONB        DEFAULT '{}'::jsonb,
    version                   INT          NOT NULL DEFAULT 1, -- Optimistic locking
    expires_at                TIMESTAMPTZ, -- Checkout attempt expiry (NULL once no longer expirable)
    created_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    UNIQUE (customer_id, idempotency_key),
    FOREIGN KEY (customer_id, idempotency_key)
      REFERENCES idempotency_keys (customer_id, key)
);

-- Core lookup indexes
CREATE INDEX idx_payments_customer_id ON payments (customer_id);
CREATE INDEX idx_payments_merchant_id ON payments (merchant_id);

-- Partial index for active/non-terminal reconciliation lookups
CREATE INDEX idx_payments_active_status
    ON payments (status)
    WHERE status NOT IN ('settled', 'failed', 'canceled', 'refunded');

-- Enforces at most ONE active or completed payment per order_id
-- ('refunded' stays excluded so a stale tab cannot re-charge a refunded order)
CREATE UNIQUE INDEX uniq_payments_active_order
    ON payments (order_id)
    WHERE status NOT IN ('failed', 'canceled');

-- Fast lookup for the abandoned-checkout expiry sweeper
CREATE INDEX idx_payments_expirable
    ON payments (expires_at)
    WHERE status IN ('created', 'pending') AND expires_at IS NOT NULL;