"use client";

import { FormEvent, useEffect, useState } from "react";
import { apiRequest } from "../src/lib/api";
import { HelpButton, type ApiMarket } from "./ProductPages";

type FuturesPosition = {
  id: string;
  marketId: number;
  symbol: string;
  side: "LONG" | "SHORT";
  leverage: number;
  quantity: string;
  entryPrice: string;
  margin: string;
  status: string;
  realizedPnl: string | null;
};

type P2POffer = {
  id: string;
  userId: number;
  username: string;
  symbol: string;
  side: "BUY" | "SELL";
  price: string;
  remaining: string;
  paymentMethod: string;
};

type P2PTrade = {
  id: string;
  symbol: string;
  amount: string;
  price: string;
  status: string;
  buyerId: number;
  sellerId: number;
};

type EarnProduct = {
  id: number;
  symbol: string;
  name: string;
  apy: string;
  lockDays: number;
  minAmount: string;
};

type EarnSubscription = {
  id: string;
  symbol: string;
  name: string;
  principal: string;
  accrued: string;
  status: string;
  lockDays: number;
};

type AdminOverview = {
  users: Array<{ id: number; username: string; publicId?: string; emailVerified: boolean; isAdmin: boolean }>;
  balances: Array<{ username: string; symbol: string; totalAmount: string; lockedAmount: string }>;
  openOrders: Array<{ id: number; username: string; symbol: string; side: string; price: string; qty: string; status: string }>;
  markets: Array<{ id: number; symbol: string; status: string }>;
};

function useNotice() {
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  return { error, notice, setError, setNotice };
}

export function FuturesPage({
  markets,
  authenticated,
  onSignIn,
}: {
  markets: ApiMarket[];
  authenticated: boolean;
  onSignIn: () => void;
}) {
  const [positions, setPositions] = useState<FuturesPosition[]>([]);
  const [marketId, setMarketId] = useState("");
  const [side, setSide] = useState<"LONG" | "SHORT">("LONG");
  const [leverage, setLeverage] = useState("2");
  const [quantity, setQuantity] = useState("");
  const [accountPassword, setAccountPassword] = useState("");
  const { error, notice, setError, setNotice } = useNotice();
  const [refreshKey, setRefreshKey] = useState(0);
  const load = () => setRefreshKey((value) => value + 1);

  useEffect(() => {
    if (!authenticated) return;
    let active = true;
    apiRequest<{ positions: FuturesPosition[] }>("/api/futures/positions")
      .then((result) => {
        if (active) setPositions(result.positions);
      })
      .catch((requestError: unknown) => {
        if (active) setError(requestError instanceof Error ? requestError.message : "Unable to load positions");
      });
    return () => {
      active = false;
    };
  }, [authenticated, refreshKey]);

  const openPosition = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setNotice("");
    try {
      const result = await apiRequest<{ entryPrice: string; margin: string }>("/api/futures/positions", {
        method: "POST",
        body: JSON.stringify({ marketId, side, leverage, quantity, password: accountPassword }),
      });
      setNotice(`Opened at ${result.entryPrice}. Margin locked: ${result.margin}.`);
      setQuantity("");
      load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Unable to open the position");
    }
  };

  return (
    <div className="page-content">
      <div className="card-title-row">
        <div>
          <p className="eyebrow">DERIVATIVES</p>
          <h1>Futures</h1>
          <p>Mark price is the latest VAULTLINE spot trade. Margin is locked in the quote asset.</p>
        </div>
        <HelpButton slug="futures" label="How futures work" />
      </div>
      {!authenticated ? (
        <button className="cta" type="button" onClick={onSignIn}>Sign in to trade futures</button>
      ) : (
        <section className="page-card">
          <form onSubmit={openPosition}>
            <label>
              Market
              <select value={marketId} onChange={(event) => setMarketId(event.target.value)} required>
                <option value="">Select a market</option>
                {markets.map((market) => (
                  <option key={market.marketId} value={market.marketId}>{market.symbol}</option>
                ))}
              </select>
            </label>
            <label>
              Side
              <select value={side} onChange={(event) => setSide(event.target.value as "LONG" | "SHORT")}>
                <option value="LONG">Long</option>
                <option value="SHORT">Short</option>
              </select>
            </label>
            <label>
              Leverage
              <input value={leverage} onChange={(event) => setLeverage(event.target.value)} inputMode="numeric" required />
            </label>
            <label>
              Quantity
              <input value={quantity} onChange={(event) => setQuantity(event.target.value)} inputMode="decimal" required />
            </label>
            <label>
              Re-enter password
              <input type="password" autoComplete="current-password" value={accountPassword} onChange={(event) => setAccountPassword(event.target.value)} required />
            </label>
            <button className="cta" type="submit">Open position</button>
          </form>
          {notice && <p>{notice}</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="open-order-list">
            {positions.length === 0 && <p>No futures positions yet.</p>}
            {positions.map((position) => (
              <div className="open-order" key={position.id}>
                <strong>{position.symbol}</strong>
                <span>{position.side} {position.leverage}x</span>
                <span>{position.quantity} @ {position.entryPrice}</span>
                <span>{position.status}{position.realizedPnl ? ` · PnL ${position.realizedPnl}` : ""}</span>
                {position.status === "OPEN" && (
                  <button
                    type="button"
                    onClick={() => {
                      void apiRequest(`/api/futures/positions/${position.id}/close`, {
                        method: "POST",
                        body: JSON.stringify({ password: accountPassword }),
                      })
                        .then(() => load())
                        .catch((requestError: unknown) => {
                          setError(requestError instanceof Error ? requestError.message : "Unable to close");
                        });
                    }}
                  >
                    Close
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function P2PPage({
  authenticated,
  userId,
  onSignIn,
}: {
  authenticated: boolean;
  userId?: number;
  onSignIn: () => void;
}) {
  const [offers, setOffers] = useState<P2POffer[]>([]);
  const [trades, setTrades] = useState<P2PTrade[]>([]);
  const [symbol, setSymbol] = useState("BTC");
  const [side, setSide] = useState<"BUY" | "SELL">("SELL");
  const [price, setPrice] = useState("");
  const [amount, setAmount] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("Bank transfer");
  const [accountPassword, setAccountPassword] = useState("");
  const { error, notice, setError, setNotice } = useNotice();
  const [refreshKey, setRefreshKey] = useState(0);
  const load = () => setRefreshKey((value) => value + 1);

  useEffect(() => {
    let active = true;
    apiRequest<{ offers: P2POffer[] }>("/api/p2p/offers")
      .then((result) => {
        if (active) setOffers(result.offers);
      })
      .catch((requestError: unknown) => {
        if (active) setError(requestError instanceof Error ? requestError.message : "Unable to load offers");
      });
    if (authenticated) {
      apiRequest<{ trades: P2PTrade[] }>("/api/p2p/trades")
        .then((result) => {
          if (active) setTrades(result.trades);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [authenticated, refreshKey]);

  const createOffer = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    try {
      await apiRequest("/api/p2p/offers", {
        method: "POST",
        body: JSON.stringify({ symbol, side, price, amount, paymentMethod, password: accountPassword }),
      });
      setNotice("Offer listed and the escrow amount is locked.");
      load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Unable to create the offer");
    }
  };

  const act = (path: string) => {
    setError("");
    void apiRequest(path, { method: "POST" })
      .then(() => {
        setNotice("Trade updated.");
        load();
      })
      .catch((requestError: unknown) => {
        setError(requestError instanceof Error ? requestError.message : "Unable to update the trade");
      });
  };

  return (
    <div className="page-content">
      <div className="card-title-row">
        <div>
          <p className="eyebrow">PEER TO PEER</p>
          <h1>P2P escrow</h1>
          <p>Sell offers lock crypto. Buy offers lock USDT. Payment outside the exchange is confirmed before release.</p>
        </div>
        <HelpButton slug="escrow" label="How escrow works" />
      </div>
      <section className="page-card">
        <div className="open-order-list">
          {offers.length === 0 && <p>No open offers.</p>}
          {offers.map((offer) => (
            <div className="open-order" key={offer.id}>
              <strong>{offer.username}</strong>
              <span>{offer.side} {offer.remaining} {offer.symbol}</span>
              <span>{offer.price} USDT · {offer.paymentMethod}</span>
              {authenticated && offer.userId === userId && (
                <button type="button" onClick={() => act(`/api/p2p/offers/${offer.id}/cancel`)}>Cancel</button>
              )}
              {authenticated && offer.userId !== userId && (
                <button type="button" onClick={() => {
                  const taken = window.prompt(`Amount of ${offer.symbol} to take`, offer.remaining);
                  if (!taken) return;
                  setError("");
                  void apiRequest(`/api/p2p/offers/${offer.id}/take`, {
                    method: "POST",
                    body: JSON.stringify({ amount: taken, password: accountPassword }),
                  }).then(() => load()).catch((requestError: unknown) => {
                    setError(requestError instanceof Error ? requestError.message : "Unable to take the offer");
                  });
                }}>
                  Take
                </button>
              )}
            </div>
          ))}
        </div>
      </section>
      {!authenticated ? (
        <button className="cta" type="button" onClick={onSignIn}>Sign in to advertise or trade</button>
      ) : (
        <section className="page-card">
          <form onSubmit={createOffer}>
            <label>Asset<input value={symbol} onChange={(event) => setSymbol(event.target.value.toUpperCase())} required /></label>
            <label>
              Side
              <select value={side} onChange={(event) => setSide(event.target.value as "BUY" | "SELL")}>
                <option value="SELL">Sell crypto</option>
                <option value="BUY">Buy crypto</option>
              </select>
            </label>
            <label>Price in USDT<input value={price} onChange={(event) => setPrice(event.target.value)} required /></label>
            <label>Amount<input value={amount} onChange={(event) => setAmount(event.target.value)} required /></label>
            <label>Payment method<input value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value)} required /></label>
            <label>
              Re-enter password
              <input type="password" autoComplete="current-password" value={accountPassword} onChange={(event) => setAccountPassword(event.target.value)} required />
            </label>
            <button className="cta" type="submit">Post offer</button>
          </form>
          {notice && <p>{notice}</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="open-order-list">
            {trades.map((trade) => (
              <div className="open-order" key={trade.id}>
                <span>{trade.symbol} {trade.amount} @ {trade.price}</span>
                <strong>{trade.status}</strong>
                {trade.status === "ESCROW" && trade.buyerId === userId && (
                  <button type="button" onClick={() => act(`/api/p2p/trades/${trade.id}/paid`)}>Payment sent</button>
                )}
                {["ESCROW", "PAID", "DISPUTED"].includes(trade.status) && trade.sellerId === userId && (
                  <button type="button" onClick={() => {
                    setError("");
                    void apiRequest(`/api/p2p/trades/${trade.id}/release`, {
                      method: "POST",
                      body: JSON.stringify({ password: accountPassword }),
                    }).then(() => {
                      setNotice("Trade updated.");
                      load();
                    }).catch((requestError: unknown) => {
                      setError(requestError instanceof Error ? requestError.message : "Unable to update the trade");
                    });
                  }}>Release</button>
                )}
                {["ESCROW", "DISPUTED"].includes(trade.status) && (
                  <button type="button" onClick={() => act(`/api/p2p/trades/${trade.id}/cancel`)}>Cancel</button>
                )}
                {["ESCROW", "PAID"].includes(trade.status) && (
                  <button type="button" onClick={() => act(`/api/p2p/trades/${trade.id}/dispute`)}>Dispute</button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function EarnPage({
  authenticated,
  onSignIn,
}: {
  authenticated: boolean;
  onSignIn: () => void;
}) {
  const [products, setProducts] = useState<EarnProduct[]>([]);
  const [subscriptions, setSubscriptions] = useState<EarnSubscription[]>([]);
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [accountPassword, setAccountPassword] = useState("");
  const { error, setError } = useNotice();
  const [refreshKey, setRefreshKey] = useState(0);
  const load = () => setRefreshKey((value) => value + 1);

  useEffect(() => {
    let active = true;
    apiRequest<{ products: EarnProduct[] }>("/api/earn/products")
      .then((result) => {
        if (active) setProducts(result.products);
      })
      .catch((requestError: unknown) => {
        if (active) setError(requestError instanceof Error ? requestError.message : "Unable to load products");
      });
    if (authenticated) {
      apiRequest<{ subscriptions: EarnSubscription[] }>("/api/earn/subscriptions")
        .then((result) => {
          if (active) setSubscriptions(result.subscriptions);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [authenticated, refreshKey]);

  return (
    <div className="page-content">
      <div className="card-title-row">
        <div>
          <p className="eyebrow">VAULTLINE EARN</p>
          <h1>Earn</h1>
          <p>Subscriptions lock principal. Rewards accrue from the stated APY and pay out on redemption.</p>
        </div>
        <HelpButton slug="earn" label="How Earn works" />
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="product-grid">
        {products.map((product) => (
          <article className="page-card product-card" key={product.id}>
            <h2>{product.symbol} {product.name}</h2>
            <strong className="apy">{(Number(product.apy) * 100).toFixed(2)}% <small>APY</small></strong>
            <div><span>Minimum</span><b>{product.minAmount}</b></div>
            <div><span>Lock</span><b>{product.lockDays === 0 ? "Flexible" : `${product.lockDays} days`}</b></div>
            {authenticated ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void apiRequest("/api/earn/subscriptions", {
                    method: "POST",
                    body: JSON.stringify({ productId: product.id, amount: amounts[product.id] ?? "", password: accountPassword }),
                  }).then(() => load()).catch((requestError: unknown) => {
                    setError(requestError instanceof Error ? requestError.message : "Unable to subscribe");
                  });
                }}
              >
                <label>
                  Amount
                  <input
                    value={amounts[product.id] ?? ""}
                    onChange={(event) => setAmounts((current) => ({ ...current, [product.id]: event.target.value }))}
                    required
                  />
                </label>
                <label>
                  Re-enter password
                  <input type="password" autoComplete="current-password" value={accountPassword} onChange={(event) => setAccountPassword(event.target.value)} required />
                </label>
                <button className="outline-button full-button" type="submit">Subscribe</button>
              </form>
            ) : (
              <button className="outline-button full-button" type="button" onClick={onSignIn}>Sign in to subscribe</button>
            )}
          </article>
        ))}
      </div>
      {authenticated && (
        <section className="page-card">
          <h2>Your subscriptions</h2>
          {subscriptions.length === 0 && <p>No subscriptions yet.</p>}
          <div className="open-order-list">
            {subscriptions.map((subscription) => (
              <div className="open-order" key={subscription.id}>
                <strong>{subscription.symbol} {subscription.name}</strong>
                <span>Principal {subscription.principal}</span>
                <span>Accrued {subscription.accrued}</span>
                <span>{subscription.status}</span>
                {subscription.status === "ACTIVE" && (
                  <button
                    type="button"
                    onClick={() => {
                      void apiRequest(`/api/earn/subscriptions/${subscription.id}/redeem`, {
                        method: "POST",
                        body: JSON.stringify({ password: accountPassword }),
                      })
                        .then(() => load())
                        .catch((requestError: unknown) => {
                          setError(requestError instanceof Error ? requestError.message : "Unable to redeem");
                        });
                    }}
                  >
                    Redeem
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function AdminPage() {
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [error, setError] = useState("");
  const [passwordDrafts, setPasswordDrafts] = useState<Record<number, string>>({});

  const [refreshKey, setRefreshKey] = useState(0);
  const load = () => setRefreshKey((value) => value + 1);

  useEffect(() => {
    let active = true;
    apiRequest<AdminOverview>("/api/admin/overview")
      .then((result) => {
        if (active) setOverview(result);
      })
      .catch((requestError: unknown) => {
        if (active) setError(requestError instanceof Error ? requestError.message : "Unable to load the operator view");
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  if (!overview) {
    return <div className="page-content">{error ? <p className="field-error">{error}</p> : <p>Loading operator view…</p>}</div>;
  }

  return (
    <div className="page-content">
      <p className="eyebrow">OPERATOR</p>
      <h1>Exchange operations</h1>
      {error && <p className="field-error" role="alert">{error}</p>}
      <section className="page-card">
        <h2>Markets</h2>
        <div className="open-order-list">
          {overview.markets.map((market) => (
            <div className="open-order" key={market.id}>
              <strong>{market.symbol}</strong>
              <span>{market.status}</span>
              <button
                type="button"
                onClick={() => {
                  void apiRequest(`/api/admin/markets/${market.id}/status`, {
                    method: "POST",
                    body: JSON.stringify({ status: market.status === "ACTIVE" ? "INACTIVE" : "ACTIVE" }),
                  }).then(() => load());
                }}
              >
                {market.status === "ACTIVE" ? "Halt" : "Resume"}
              </button>
            </div>
          ))}
        </div>
      </section>
      <section className="page-card">
        <h2>Users</h2>
        <div className="open-order-list">
          {overview.users.map((user) => (
            <div className="open-order" key={user.id}>
              <strong>{user.username}</strong>
              <span>{user.publicId || "--------"}</span>
              <span>{user.emailVerified ? "Verified" : "Unverified"}</span>
              <span>{user.isAdmin ? "Operator" : "User"}</span>
              <input
                type="password"
                placeholder="New password"
                value={passwordDrafts[user.id] ?? ""}
                onChange={(event) => setPasswordDrafts((current) => ({ ...current, [user.id]: event.target.value }))}
              />
              <button
                type="button"
                onClick={() => {
                  void apiRequest(`/api/admin/users/${user.id}/password`, {
                    method: "POST",
                    body: JSON.stringify({ password: passwordDrafts[user.id] ?? "" }),
                  }).then(() => setPasswordDrafts((current) => ({ ...current, [user.id]: "" })))
                    .catch((requestError: unknown) => {
                      setError(requestError instanceof Error ? requestError.message : "Unable to reset the password");
                    });
                }}
              >
                Reset password
              </button>
            </div>
          ))}
        </div>
      </section>
      <section className="page-card">
        <h2>Balances</h2>
        <div className="open-order-list">
          {overview.balances.map((balance) => (
            <div className="open-order" key={`${balance.username}-${balance.symbol}`}>
              <strong>{balance.username}</strong>
              <span>{balance.symbol}</span>
              <span>Total {balance.totalAmount}</span>
              <span>Locked {balance.lockedAmount}</span>
            </div>
          ))}
        </div>
      </section>
      <section className="page-card">
        <h2>Open orders</h2>
        <div className="open-order-list">
          {overview.openOrders.length === 0 && <p>No open orders.</p>}
          {overview.openOrders.map((order) => (
            <div className="open-order" key={order.id}>
              <strong>{order.username}</strong>
              <span>{order.symbol} {order.side}</span>
              <span>{order.qty} @ {order.price}</span>
              <span>{order.status}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
