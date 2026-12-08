CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    username VARCHAR(254) UNIQUE NOT NULL,
    password_hash VARCHAR(256) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS stocks (
    id SERIAL PRIMARY KEY,
    title VARCHAR(100) NOT NULL,
    symbol VARCHAR(10) UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS balances (
    user_id INT REFERENCES users(id) ON DELETE RESTRICT,
    asset_id INT REFERENCES stocks(id) ON DELETE RESTRICT,
    total_amount NUMERIC(28,8) NOT NULL DEFAULT 0,
    locked_amount NUMERIC(28,8) NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, asset_id),
    CONSTRAINT check_total_positive CHECK (total_amount >= 0),
    CONSTRAINT check_locked_positive CHECK (locked_amount >= 0),
    CONSTRAINT check_locked_le_total CHECK (total_amount >= locked_amount)
);

CREATE TABLE IF NOT EXISTS markets (
    id SERIAL PRIMARY KEY,
    symbol VARCHAR(30) UNIQUE NOT NULL,
    base_asset_id INT NOT NULL REFERENCES stocks(id) ON DELETE RESTRICT,
    quote_asset_id INT NOT NULL REFERENCES stocks(id) ON DELETE RESTRICT,
    price_precision SMALLINT NOT NULL DEFAULT 8 CHECK (price_precision BETWEEN 0 AND 18),
    qty_precision SMALLINT NOT NULL DEFAULT 8 CHECK (qty_precision BETWEEN 0 AND 18),
    status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'INACTIVE')),
    CONSTRAINT check_market_assets_differ CHECK (base_asset_id <> quote_asset_id),
    CONSTRAINT unique_market_assets UNIQUE (base_asset_id, quote_asset_id)
);

CREATE TABLE IF NOT EXISTS orders (
    id SERIAL PRIMARY KEY,
    user_id INT REFERENCES users(id) ON DELETE CASCADE,
    stock_id INT REFERENCES stocks(id) ON DELETE CASCADE,
    market_id INT REFERENCES markets(id) ON DELETE RESTRICT,
    side VARCHAR(4) NOT NULL CONSTRAINT check_order_side CHECK (side IN ('BUY', 'SELL')),
    type VARCHAR(6) NOT NULL CONSTRAINT check_order_type CHECK (type IN ('LIMIT', 'MARKET')),
    price NUMERIC(28,8) NOT NULL,
    qty NUMERIC(28,8) NOT NULL,
    quote_amount NUMERIC(28,8),
    filled_qty NUMERIC(28,8) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CONSTRAINT check_order_status CHECK (
            status IN ('PENDING', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED')
        ),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT check_qty_positive CHECK (qty > 0),
    CONSTRAINT check_filled_qty CHECK (filled_qty <= qty)
);

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS market_id INT REFERENCES markets(id) ON DELETE RESTRICT;

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS quote_amount NUMERIC(28,8);

ALTER TABLE orders
    DROP CONSTRAINT IF EXISTS check_qty_positive;
ALTER TABLE orders
    ADD CONSTRAINT check_qty_positive CHECK (
        (type = 'MARKET' AND side = 'BUY'
         AND quote_amount IS NOT NULL AND quote_amount > 0)
        OR qty > 0
    );

ALTER TABLE orders
    DROP CONSTRAINT IF EXISTS check_filled_qty;
ALTER TABLE orders
    ADD CONSTRAINT check_filled_qty CHECK (
        (type = 'MARKET' AND side = 'BUY') OR filled_qty <= qty
    );

ALTER TABLE orders
    DROP CONSTRAINT IF EXISTS check_market_buy_quote_amount;
ALTER TABLE orders
    ADD CONSTRAINT check_market_buy_quote_amount CHECK (
        (type = 'MARKET' AND side = 'BUY'
         AND quote_amount IS NOT NULL AND quote_amount > 0)
        OR ((type <> 'MARKET' OR side <> 'BUY') AND quote_amount IS NULL)
    );

CREATE TABLE IF NOT EXISTS fills (
    id SERIAL PRIMARY KEY,
    stock_id INT REFERENCES stocks(id) ON DELETE RESTRICT,
    market_id INT REFERENCES markets(id) ON DELETE RESTRICT,
    price NUMERIC(28,8) NOT NULL,
    qty NUMERIC(28,8) NOT NULL,
    buy_order_id INT REFERENCES orders(id) ON DELETE RESTRICT,
    sell_order_id INT REFERENCES orders(id) ON DELETE RESTRICT,
    executed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE fills
    ADD COLUMN IF NOT EXISTS market_id INT REFERENCES markets(id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS trades (
    id SERIAL PRIMARY KEY,
    market_id INT REFERENCES markets(id) ON DELETE RESTRICT,
    buyer_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    seller_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    symbol VARCHAR(30) NOT NULL,
    quantity NUMERIC(28,8) NOT NULL CHECK (quantity > 0),
    buyer_order_id INT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    seller_order_id INT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    price NUMERIC(28,8) NOT NULL CHECK (price > 0),
    executed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE trades
    ADD COLUMN IF NOT EXISTS market_id INT REFERENCES markets(id) ON DELETE RESTRICT;

ALTER TABLE trades
    ALTER COLUMN market_id DROP NOT NULL;

UPDATE orders o
SET market_id = NULL
FROM markets m
WHERE o.market_id = m.id
  AND NOT EXISTS (
      SELECT 1
      FROM balances b
      WHERE b.user_id = o.user_id
        AND b.asset_id = m.quote_asset_id
  );

UPDATE orders o
SET filled_qty = GREATEST(o.filled_qty, LEAST(o.qty, execution.filled_qty)),
    status = CASE
        WHEN GREATEST(o.filled_qty, LEAST(o.qty, execution.filled_qty)) >= o.qty
            THEN 'FILLED'
        ELSE 'PARTIALLY_FILLED'
    END
FROM (
    SELECT order_id, SUM(quantity) AS filled_qty
    FROM (
        SELECT buyer_order_id AS order_id, quantity FROM trades
        UNION ALL
        SELECT seller_order_id AS order_id, quantity FROM trades
    ) trade_orders
    GROUP BY order_id
) execution
WHERE o.id = execution.order_id
  AND o.status IN ('PENDING', 'PARTIALLY_FILLED')
  AND execution.filled_qty > 0;

UPDATE fills f
SET market_id = NULL
FROM orders buy_order, orders sell_order
WHERE f.market_id IS NOT NULL
  AND buy_order.id = f.buy_order_id
  AND sell_order.id = f.sell_order_id
  AND (
      buy_order.market_id IS DISTINCT FROM sell_order.market_id
      OR f.market_id IS DISTINCT FROM buy_order.market_id
  );

UPDATE fills f
SET market_id = buy_order.market_id
FROM orders buy_order, orders sell_order
WHERE f.market_id IS NULL
  AND buy_order.id = f.buy_order_id
  AND sell_order.id = f.sell_order_id
  AND buy_order.market_id IS NOT NULL
  AND buy_order.market_id = sell_order.market_id;

UPDATE trades t
SET market_id = NULL
FROM orders buyer_order, orders seller_order
WHERE t.market_id IS NOT NULL
  AND buyer_order.id = t.buyer_order_id
  AND seller_order.id = t.seller_order_id
  AND (
      buyer_order.market_id IS DISTINCT FROM seller_order.market_id
      OR t.market_id IS DISTINCT FROM buyer_order.market_id
  );

UPDATE trades t
SET market_id = buyer_order.market_id
FROM orders buyer_order, orders seller_order
WHERE t.market_id IS NULL
  AND buyer_order.id = t.buyer_order_id
  AND seller_order.id = t.seller_order_id
  AND buyer_order.market_id IS NOT NULL
  AND buyer_order.market_id = seller_order.market_id;

CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_market_status ON orders(market_id, status);
CREATE INDEX IF NOT EXISTS idx_fills_stock ON fills(stock_id);
CREATE INDEX IF NOT EXISTS idx_fills_market ON fills(market_id);
CREATE INDEX IF NOT EXISTS idx_trades_market_executed
    ON trades(market_id, executed_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_trades_order_pair
    ON trades(buyer_order_id, seller_order_id);


CREATE TABLE IF NOT EXISTS outbox_events (
    id BIGSERIAL UNIQUE NOT NULL,
    event_key TEXT PRIMARY KEY,
    destination VARCHAR(8) NOT NULL
        CHECK (destination IN ('STREAM', 'CHANNEL')),
    target VARCHAR(100) NOT NULL,
    event_type VARCHAR(40) NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    published_at TIMESTAMPTZ,
    processed_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error TEXT,
    CONSTRAINT check_outbox_target_not_empty CHECK (length(trim(target)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
    ON outbox_events(id)
    WHERE processed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_market_open_created
    ON orders(market_id, created_at, id)
    WHERE status IN ('PENDING', 'PARTIALLY_FILLED')
      AND type = 'LIMIT';

-- Older databases may already have users(id) only. CREATE TABLE IF NOT EXISTS
-- does not add the account columns those rows need.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(254);
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash VARCHAR(256);
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE users ALTER COLUMN username TYPE VARCHAR(254);
ALTER TABLE users ALTER COLUMN password_hash TYPE VARCHAR(256);
ALTER TABLE users ALTER COLUMN username SET NOT NULL;
ALTER TABLE users ALTER COLUMN password_hash SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users (username);

INSERT INTO stocks (title, symbol)
VALUES
    ('Bitcoin', 'BTC'),
    ('Ethereum', 'ETH'),
    ('Tether', 'USDT'),
    ('Solana', 'SOL'),
    ('XRP', 'XRP'),
    ('BNB', 'BNB')
ON CONFLICT (symbol) DO NOTHING;

INSERT INTO markets (symbol, base_asset_id, quote_asset_id, price_precision, qty_precision, status)
SELECT seed.symbol, base.id, quote.id, seed.price_precision, seed.qty_precision, 'ACTIVE'
FROM (
    VALUES
        ('BTC/USDT', 'BTC', 'USDT', 2, 6),
        ('ETH/USDT', 'ETH', 'USDT', 2, 5),
        ('SOL/USDT', 'SOL', 'USDT', 2, 3),
        ('XRP/USDT', 'XRP', 'USDT', 4, 1),
        ('BNB/USDT', 'BNB', 'USDT', 2, 3)
) AS seed(symbol, base_symbol, quote_symbol, price_precision, qty_precision)
JOIN stocks base ON base.symbol = seed.base_symbol
JOIN stocks quote ON quote.symbol = seed.quote_symbol
ON CONFLICT (symbol) DO UPDATE SET status = 'ACTIVE';

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS public_id VARCHAR(8);
CREATE UNIQUE INDEX IF NOT EXISTS users_public_id_key ON users (public_id);
UPDATE users
SET email_verified = TRUE
WHERE email_verified = FALSE;

CREATE TABLE IF NOT EXISTS auth_tokens (
    id BIGSERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose VARCHAR(24) NOT NULL CHECK (purpose IN ('verify-email', 'reset-password')),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS wallet_transfers (
    id BIGSERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    asset_id INT NOT NULL REFERENCES stocks(id),
    direction VARCHAR(8) NOT NULL CHECK (direction IN ('DEPOSIT', 'WITHDRAW')),
    amount NUMERIC(28,8) NOT NULL CHECK (amount > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS futures_positions (
    id BIGSERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    market_id INT NOT NULL REFERENCES markets(id),
    side VARCHAR(5) NOT NULL CHECK (side IN ('LONG', 'SHORT')),
    leverage INT NOT NULL CHECK (leverage BETWEEN 1 AND 20),
    quantity NUMERIC(28,8) NOT NULL CHECK (quantity > 0),
    entry_price NUMERIC(28,8) NOT NULL CHECK (entry_price > 0),
    margin NUMERIC(28,8) NOT NULL CHECK (margin > 0),
    status VARCHAR(16) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'LIQUIDATED')),
    opened_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    closed_at TIMESTAMPTZ,
    close_price NUMERIC(28,8),
    realized_pnl NUMERIC(28,8)
);

CREATE TABLE IF NOT EXISTS p2p_offers (
    id BIGSERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    asset_id INT NOT NULL REFERENCES stocks(id),
    side VARCHAR(4) NOT NULL CHECK (side IN ('BUY', 'SELL')),
    price NUMERIC(28,8) NOT NULL CHECK (price > 0),
    total_amount NUMERIC(28,8) NOT NULL CHECK (total_amount > 0),
    remaining NUMERIC(28,8) NOT NULL CHECK (remaining >= 0),
    payment_method VARCHAR(80) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'CANCELLED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS p2p_trades (
    id BIGSERIAL PRIMARY KEY,
    offer_id BIGINT NOT NULL REFERENCES p2p_offers(id),
    buyer_id INT NOT NULL REFERENCES users(id),
    seller_id INT NOT NULL REFERENCES users(id),
    asset_id INT NOT NULL REFERENCES stocks(id),
    amount NUMERIC(28,8) NOT NULL CHECK (amount > 0),
    price NUMERIC(28,8) NOT NULL CHECK (price > 0),
    status VARCHAR(16) NOT NULL DEFAULT 'ESCROW' CHECK (status IN ('ESCROW', 'PAID', 'RELEASED', 'CANCELLED', 'DISPUTED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS earn_products (
    id SERIAL PRIMARY KEY,
    asset_id INT NOT NULL REFERENCES stocks(id),
    name VARCHAR(40) NOT NULL,
    apy NUMERIC(8,4) NOT NULL CHECK (apy >= 0),
    lock_days INT NOT NULL CHECK (lock_days >= 0),
    min_amount NUMERIC(28,8) NOT NULL CHECK (min_amount > 0),
    UNIQUE (asset_id, name)
);

CREATE TABLE IF NOT EXISTS earn_subscriptions (
    id BIGSERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    product_id INT NOT NULL REFERENCES earn_products(id),
    principal NUMERIC(28,8) NOT NULL CHECK (principal > 0),
    accrued NUMERIC(28,8) NOT NULL DEFAULT 0 CHECK (accrued >= 0),
    status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REDEEMED')),
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_accrual_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    redeemed_at TIMESTAMPTZ
);

INSERT INTO earn_products (asset_id, name, apy, lock_days, min_amount)
SELECT id, 'Flexible', 0.0500, 0, 10 FROM stocks WHERE symbol = 'USDT'
ON CONFLICT (asset_id, name) DO NOTHING;

INSERT INTO earn_products (asset_id, name, apy, lock_days, min_amount)
SELECT id, 'Fixed 30 days', 0.0300, 30, 0.001 FROM stocks WHERE symbol = 'BTC'
ON CONFLICT (asset_id, name) DO NOTHING;

INSERT INTO earn_products (asset_id, name, apy, lock_days, min_amount)
SELECT id, 'Flexible', 0.0400, 0, 0.01 FROM stocks WHERE symbol = 'ETH'
ON CONFLICT (asset_id, name) DO NOTHING;
