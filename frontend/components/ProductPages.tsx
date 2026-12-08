"use client";

import {
  BarChart3,
  ChevronRight,
  Clock3,
  LockKeyhole,
  MessageCircle,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { apiRequest } from "../src/lib/api";

export type ApiMarket = {
  marketId: number;
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  pricePrecision: number;
  qtyPrecision: number;
  lastPrice: string | null;
  lastTradeAt: string | null;
};

export const CHART_MARKETS = [
  {
    symbol: "BTC/USDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    binanceSymbol: "BTCUSDT",
  },
  {
    symbol: "ETH/USDT",
    baseAsset: "ETH",
    quoteAsset: "USDT",
    binanceSymbol: "ETHUSDT",
  },
  {
    symbol: "SOL/USDT",
    baseAsset: "SOL",
    quoteAsset: "USDT",
    binanceSymbol: "SOLUSDT",
  },
  {
    symbol: "XRP/USDT",
    baseAsset: "XRP",
    quoteAsset: "USDT",
    binanceSymbol: "XRPUSDT",
  },
  {
    symbol: "BNB/USDT",
    baseAsset: "BNB",
    quoteAsset: "USDT",
    binanceSymbol: "BNBUSDT",
  },
] as const;
export const TRADABLE_MARKETS: ReadonlySet<string> = new Set(
  CHART_MARKETS.map((market) => market.symbol),
);

export type ApiBalance = {
  assetId: number;
  symbol: string;
  name: string;
  totalAmount: string;
  lockedAmount: string;
  available: string;
};

export type CurrentUser = {
  id: number;
  username: string;
};

function PageHeader({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow: string;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="page-header">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h1>{title}</h1>
        <p className="page-description">{description}</p>
      </div>
      {action}
    </div>
  );
}

type HelpSlug = "escrow" | "futures" | "earn";
type HelpArticle = {
  title: string;
  summary: string;
  steps: string[];
  demoNotice: string;
};

function HelpButton({ slug, label }: { slug: HelpSlug; label: string }) {
  const [article, setArticle] = useState<HelpArticle | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const openHelp = async () => {
    setLoading(true);
    setError("");
    try {
      const payload = await apiRequest<{ article?: HelpArticle }>(
        `/api/help/${slug}`,
      );
      if (!payload.article) throw new Error("Help content is unavailable");
      setArticle(payload.article);
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Unable to load help content",
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <button className="outline-button" onClick={openHelp} disabled={loading}>
        {loading ? "Loading…" : label}
      </button>
      {(article || error) && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => {
            setArticle(null);
            setError("");
          }}
        >
          <section
            className="help-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${slug}-help-title`}
            onClick={(event) => event.stopPropagation()}
          >
            <button
              className="modal-close"
              aria-label="Close help"
              onClick={() => {
                setArticle(null);
                setError("");
              }}
            >
              <X size={16} />
            </button>
            {error ? (
              <>
                <p className="eyebrow">HELP CENTER</p>
                <h2>Unable to load guidance</h2>
                <p className="modal-error">
                  {error}
                </p>
              </>
            ) : (
              article && (
                <>
                  <p className="eyebrow">HELP CENTER</p>
                  <h2 id={`${slug}-help-title`}>{article.title}</h2>
                  <p className="modal-summary">{article.summary}</p>
                  <ol>
                    {article.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                  <p className="modal-demo">
                    <ShieldCheck size={14} /> {article.demoNotice}
                  </p>
                </>
              )
            )}
          </section>
        </div>
      )}
    </>
  );
}

export function HomePage({
  markets,
  marketsStatus,
  pageError,
  authenticated,
  onStartTrading,
  onSelectMarket,
  onViewMarkets,
  onRetryMarkets,
}: {
  markets: ApiMarket[];
  marketsStatus: "loading" | "ready" | "error";
  pageError: string;
  authenticated: boolean;
  onStartTrading: () => void;
  onSelectMarket: (symbol: string) => void;
  onViewMarkets: () => void;
  onRetryMarkets: () => void;
}) {
  const tradableCount =
    marketsStatus === "ready"
      ? markets.filter((market) => TRADABLE_MARKETS.has(market.symbol)).length
      : null;

  return (
    <div className="page-content landing-page">
      <section className="landing-hero">
        <div className="landing-copy">
          <p className="landing-kicker">
            <span className="status-dot" /> VAULTLINE SPOT EXCHANGE
          </p>
          <h1>
            Trade digital assets
            <br />
            <em>with more clarity.</em>
          </h1>
          <p className="landing-intro">
            A focused spot terminal for limit and market orders,
            market-specific order books, and balances backed by your VAULTLINE
            account.
          </p>
          <div className="landing-actions">
            <button className="cta landing-primary-cta" onClick={onStartTrading}>
              {authenticated ? "Open trading terminal" : "Sign in to start trading"}
              <ChevronRight size={16} />
            </button>
            <button className="outline-button landing-secondary-cta" onClick={onViewMarkets}>
              Explore spot markets
            </button>
          </div>
          <p className="landing-signin-note">
            Limit and market spot orders are connected for signed-in accounts.
          </p>
          <div className="landing-stats" aria-label="Exchange capabilities">
            <div>
              <strong>{marketsStatus === "ready" ? markets.length : "—"}</strong>
              <span>Active spot markets</span>
            </div>
            <div>
              <strong>{tradableCount === null ? "—" : tradableCount}</strong>
              <span>VAULTLINE tradable</span>
            </div>
            <div>
              <strong>Limit + Market</strong>
              <span>Spot order types</span>
            </div>
          </div>
        </div>
        <aside className="landing-market-card">
          <div className="landing-market-heading">
            <div>
              <p className="eyebrow">MARKET OVERVIEW</p>
              <h2>Spot markets</h2>
            </div>
            <span className="landing-data-status">
              <i className={`status-dot ${marketsStatus === "error" ? "offline" : ""}`} />
              {marketsStatus === "ready"
                ? "DATABASE"
                : marketsStatus === "error"
                  ? "UNAVAILABLE"
                  : "CONNECTING"}
            </span>
          </div>
          {markets.length > 0 ? (
            <div className="landing-market-list">
              {markets.slice(0, 5).map((market) => {
                const tradable = TRADABLE_MARKETS.has(market.symbol);
                return (
                  <div className="landing-market-row" key={market.marketId}>
                    <div className="landing-asset-name">
                      <span className={`asset-icon ${market.baseAsset.toLowerCase()}`}>
                        {market.baseAsset.slice(0, 1)}
                      </span>
                      <div>
                        <strong>{market.symbol}</strong>
                        <small>
                          {market.baseAsset} / {market.quoteAsset}
                        </small>
                      </div>
                    </div>
                    <div className="landing-market-value">
                      <strong className="mono">
                        {market.lastPrice
                          ? `${market.lastPrice} ${market.quoteAsset}`
                          : "No internal trades"}
                      </strong>
                      <small>{tradable ? "VAULTLINE spot" : "Reference only"}</small>
                    </div>
                    <button
                      type="button"
                      className="landing-market-action"
                      onClick={() => onSelectMarket(market.symbol)}
                      aria-label={`Trade ${market.symbol}`}
                    >
                      {tradable ? "Trade" : "View"} <ChevronRight size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              className="landing-market-empty"
              role={marketsStatus === "error" ? "alert" : "status"}
            >
              <BarChart3 size={22} />
              <strong>
                {marketsStatus === "error"
                  ? "Market data is unavailable"
                  : marketsStatus === "loading"
                    ? "Connecting to database markets"
                    : "No active markets"}
              </strong>
              <span>
                {marketsStatus === "error"
                  ? pageError || "Check the VAULTLINE API connection and try again."
                  : "Active market pairs will appear here when the API responds."}
              </span>
              {marketsStatus === "error" && (
                <button
                  type="button"
                  className="landing-retry"
                  onClick={onRetryMarkets}
                >
                  Retry connection
                </button>
              )}
            </div>
          )}
          <button className="landing-all-markets" onClick={onViewMarkets}>
            View all markets <ChevronRight size={14} />
          </button>
        </aside>
      </section>

      <section className="landing-benefits" aria-label="VAULTLINE features">
        <article>
          <span className="landing-benefit-icon"><BarChart3 size={17} /></span>
          <div>
            <strong>Market-specific order books</strong>
            <p>Spot depth and internal trades stay scoped to the selected pair.</p>
          </div>
        </article>
        <article>
          <span className="landing-benefit-icon"><ShieldCheck size={17} /></span>
          <div>
            <strong>Account-backed balances</strong>
            <p>Wallet balances and order history come from your signed-in account.</p>
          </div>
        </article>
        <article>
          <span className="landing-benefit-icon"><LockKeyhole size={17} /></span>
          <div>
            <strong>Clear project scope</strong>
            <p>Futures, P2P, and Earn are labeled previews, not live services.</p>
          </div>
        </article>
      </section>

      <section className="landing-bottom-cta">
        <div>
          <p className="eyebrow">READY WHEN YOU ARE</p>
          <h2>Start with the markets. Trade after signing in.</h2>
        </div>
        <button className="cta" onClick={onStartTrading}>
          {authenticated ? "Open trading terminal" : "Sign in to trade"}
          <ChevronRight size={15} />
        </button>
      </section>
    </div>
  );
}

export function MarketsPage({
  markets,
  marketsStatus,
  onSelectMarket,
}: {
  markets: ApiMarket[];
  marketsStatus: "loading" | "ready" | "error";
  onSelectMarket: (symbol: string) => void;
}) {
  const marketsBySymbol = new Map(
    markets.map((market) => [market.symbol, market]),
  );
  const chartMarketSymbols = new Set<string>(
    CHART_MARKETS.map((market) => market.symbol),
  );
  const rows = [
    ...markets.map((market) => ({
      symbol: market.symbol,
      baseAsset: market.baseAsset,
      quoteAsset: market.quoteAsset,
      market,
      chartSupported: chartMarketSymbols.has(market.symbol),
    })),
    ...CHART_MARKETS.filter((market) => !marketsBySymbol.has(market.symbol)).map(
      (market) => ({
        symbol: market.symbol,
        baseAsset: market.baseAsset,
        quoteAsset: market.quoteAsset,
        market: null,
        chartSupported: true,
      }),
    ),
  ];

  return (
    <div className="page-content">
      <PageHeader
        eyebrow="MARKET OVERVIEW"
        title="Available spot markets."
        description="Five live reference pairs. Active VAULTLINE spot markets are available to trade."
        action={
          <button
            className="cta small-cta"
            onClick={() =>
              onSelectMarket(
                markets.find((market) => TRADABLE_MARKETS.has(market.symbol))
                  ?.symbol ?? "BTC/USDT",
              )
            }
          >
            Open terminal <ChevronRight size={14} />
          </button>
        }
      />
      <section className="page-card">
        <div className="card-title-row">
          <div>
            <h2>Spot markets</h2>
            <p>
              Database status controls trading; external reference charts remain
              viewable.
            </p>
          </div>
        </div>
        {marketsStatus === "error" && (
          <div className="market-api-notice" role="status">
            VAULTLINE trading status is unavailable. You can still open the
            external reference charts.
          </div>
        )}
        <div className="asset-table market-table">
          <div className="table-head">
            <span>Market</span>
            <span>Last VAULTLINE trade</span>
            <span>Availability</span>
            <span>Price / qty precision</span>
            <span />
          </div>
          {rows.map((row) => {
            const tradable = Boolean(
              marketsStatus === "ready" &&
                row.market &&
                TRADABLE_MARKETS.has(row.symbol),
            );
            const availability =
              marketsStatus === "loading" && !row.market
                ? "Checking database"
                : marketsStatus === "error"
                  ? "Status unavailable"
                  : tradable
                    ? "VAULTLINE spot"
                    : row.market
                      ? "Terminal not supported"
                      : "Not listed for trading";

            return (
              <div className="table-row" key={row.symbol}>
                <div className="asset-name">
                  <span className={`asset-icon ${row.baseAsset.toLowerCase()}`}>
                    {row.baseAsset.slice(0, 1)}
                  </span>
                  <div>
                    <strong>{row.symbol}</strong>
                    <small>
                      {row.baseAsset} / {row.quoteAsset}
                    </small>
                  </div>
                </div>
                <strong className="mono">
                  {row.market?.lastPrice
                    ? `${row.market.lastPrice} ${row.quoteAsset}`
                    : row.market
                      ? "No VAULTLINE trades"
                      : "External chart"}
                </strong>
                <span
                  className={`market-status${tradable ? " is-tradable" : ""}`}
                >
                  {availability}
                </span>
                <span>
                  {row.market
                    ? `${row.market.pricePrecision} / ${row.market.qtyPrecision}`
                    : "—"}
                </span>
                {row.chartSupported ? (
                  <button
                    className="row-action"
                    onClick={() => onSelectMarket(row.symbol)}
                  >
                    {tradable ? "Trade" : "View chart"} <ChevronRight size={13} />
                  </button>
                ) : (
                  <span className="market-action-disabled">Unavailable</span>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

export function FuturesPage() {
  return (
    <div className="page-content">
      <PageHeader
        eyebrow="DERIVATIVES"
        title="Futures, with guardrails."
        description="This section is a visual prototype only."
        action={<HelpButton slug="futures" label="How futures work" />}
      />
      <div className="demo-banner">
        Demo UI only — no futures orders, positions, margin, or settlement are connected.
      </div>
      <div className="futures-preview-grid">
        <section className="page-card futures-preview-chart">
          <div className="card-title-row">
            <div>
              <h2>Perpetual contract workspace</h2>
              <p>Interface preview · no futures market data is loaded.</p>
            </div>
            <span className="preview-pill">UI PREVIEW</span>
          </div>
          <div className="futures-preview-instrument">
            <div>
              <span>Example contract layout</span>
              <strong>BTC/USDT perpetual</strong>
            </div>
            <div>
              <span>Mark / index price</span>
              <strong>Not connected</strong>
            </div>
            <div>
              <span>Funding</span>
              <strong>Not calculated</strong>
            </div>
          </div>
          <div
            className="futures-chart-placeholder"
            role="img"
            aria-label="Illustrative futures chart placeholder; no futures data connected"
          >
            <div className="futures-chart-grid" />
            <div className="futures-chart-message">
              <Clock3 size={20} />
              <strong>Futures feed not connected</strong>
              <span>
                External spot reference prices are not futures contract prices.
              </span>
            </div>
          </div>
          <div className="preview-caption">
            <span>Chart controls preview</span>
            <span>1m &nbsp; 5m &nbsp; 1h &nbsp; 1d</span>
          </div>
        </section>
        <aside className="page-card futures-ticket-preview">
          <div className="card-title-row">
            <div>
              <h2>Order ticket</h2>
              <p>Controls shown for layout only.</p>
            </div>
            <span className="preview-pill">DISABLED</span>
          </div>
          <div className="preview-stat">
            <span>Margin mode</span>
            <strong>Not connected</strong>
          </div>
          <div className="preview-stat">
            <span>Leverage</span>
            <strong>Not configured</strong>
          </div>
          <div className="preview-stat">
            <span>Available margin</span>
            <strong>—</strong>
          </div>
          <div className="preview-stat">
            <span>Estimated liquidation</span>
            <strong>—</strong>
          </div>
          <button className="cta preview-disabled-action" type="button" disabled>
            Futures orders unavailable
          </button>
          <p className="preview-footnote">
            No margin or position data is read or changed by this screen.
          </p>
        </aside>
      </div>
      <div className="info-cards futures-info-cards">
        <div>
          <LockKeyhole size={18} />
          <strong>Position margin</strong>
          <span>Would track collateral and open positions when implemented.</span>
        </div>
        <div>
          <Clock3 size={18} />
          <strong>Funding schedule</strong>
          <span>No funding rate or settlement schedule is currently calculated.</span>
        </div>
        <div>
          <ShieldCheck size={18} />
          <strong>Risk controls</strong>
          <span>Liquidation checks are not connected; no orders can be placed.</span>
        </div>
      </div>
    </div>
  );
}

export function P2PPage() {
  return (
    <div className="page-content">
      <PageHeader
        eyebrow="PEER TO PEER"
        title="Peer-to-peer trading."
        description="This section is a visual prototype only."
        action={<HelpButton slug="escrow" label="How escrow works" />}
      />
      <div className="demo-banner">
        Demo UI only — advertiser listings, payments, escrow, chat, and disputes are not connected.
      </div>
      <div className="p2p-preview-toolbar" aria-label="P2P controls preview">
        <span>Buy / sell filters</span>
        <span>Asset: USDT</span>
        <span>Payment method: Not configured</span>
        <span className="preview-pill">PREVIEW ONLY</span>
      </div>
      <section className="page-card p2p-preview-board">
        <div className="card-title-row">
          <div>
            <h2>Advertiser offers</h2>
            <p>Offer details are intentionally not populated with sample listings.</p>
          </div>
          <span className="preview-pill">NO LIVE LISTINGS</span>
        </div>
        <div className="p2p-preview-content">
          <div className="p2p-list-preview">
            <div className="p2p-preview-columns">
              <span>Advertiser</span>
              <span>Price / limits</span>
              <span>Payment</span>
              <span>Action</span>
            </div>
            <div className="p2p-preview-empty">
              <Users size={22} />
              <div>
                <strong>Advertiser data is not connected</strong>
                <span>
                  No offers, account details, or payment instructions are shown.
                </span>
              </div>
            </div>
          </div>
          <aside className="p2p-workflow-preview">
            <p className="eyebrow">WORKFLOW PREVIEW</p>
            <div>
              <span>01</span>
              <section>
                <strong>Choose an offer</strong>
                <small>Advertiser records are not loaded.</small>
              </section>
            </div>
            <div>
              <span>02</span>
              <section>
                <strong>Complete payment</strong>
                <small>No payment provider is connected.</small>
              </section>
            </div>
            <div>
              <span>03</span>
              <section>
                <strong>Release from escrow</strong>
                <small>No assets are held or released.</small>
              </section>
            </div>
          </aside>
        </div>
      </section>
      <div className="info-cards">
        <div>
          <LockKeyhole size={18} />
          <strong>Escrow workflow</strong>
          <span>Illustrative only; no assets are held.</span>
        </div>
        <div>
          <MessageCircle size={18} />
          <strong>Order chat</strong>
          <span>Messaging is not connected.</span>
        </div>
        <div>
          <ShieldCheck size={18} />
          <strong>Advertiser verification</strong>
          <span>No advertiser records are loaded.</span>
        </div>
      </div>
    </div>
  );
}

export function EarnPage() {
  return (
    <div className="page-content">
      <PageHeader
        eyebrow="VAULTLINE EARN"
        title="Earn products."
        description="This section is a visual prototype only."
        action={<HelpButton slug="earn" label="How Earn works" />}
      />
      <div className="demo-banner">
        Demo UI only — products, balances, subscriptions, and yield are not connected.
      </div>
      <section className="page-card earn-preview-summary">
        <div>
          <p className="eyebrow">ACCOUNT OVERVIEW · PREVIEW</p>
          <h2>Earn dashboard</h2>
          <p>
            Balances and returns remain blank until an Earn ledger is connected.
          </p>
        </div>
        <div className="earn-preview-values">
          <div>
            <span>Subscribed principal</span>
            <strong>—</strong>
            <small>Not connected</small>
          </div>
          <div>
            <span>Accrued rewards</span>
            <strong>—</strong>
            <small>Not calculated</small>
          </div>
          <div>
            <span>Next distribution</span>
            <strong>—</strong>
            <small>No schedule configured</small>
          </div>
        </div>
      </section>
      <div className="product-grid earn-preview-products">
        {[
          {
            title: "Flexible",
            description: "An illustrative product card for on-demand subscriptions.",
            icon: <ShieldCheck size={17} />,
          },
          {
            title: "Fixed term",
            description: "A preview of term details and maturity information.",
            icon: <Clock3 size={17} />,
          },
          {
            title: "Staking",
            description: "A layout for staking terms and reward schedules.",
            icon: <LockKeyhole size={17} />,
          },
        ].map((product) => (
          <article className="page-card product-card" key={product.title}>
            <span className="product-icon">{product.icon}</span>
            <span className="preview-pill">PREVIEW ONLY</span>
            <h2>{product.title}</h2>
            <p>{product.description}</p>
            <strong className="apy">
              — <small>APY not configured</small>
            </strong>
            <div>
              <span>Minimum amount</span>
              <b>Not configured</b>
            </div>
            <div>
              <span>Subscription status</span>
              <b>Unavailable</b>
            </div>
            <button className="outline-button full-button" type="button" disabled>
              Earn subscriptions unavailable
            </button>
          </article>
        ))}
      </div>
      <div className="info-cards earn-info-cards">
        <div>
          <ShieldCheck size={18} />
          <strong>Transparent terms</strong>
          <span>Rate, duration, and eligibility are not yet configured.</span>
        </div>
        <div>
          <Clock3 size={18} />
          <strong>Reward schedule</strong>
          <span>No accrual or distribution job runs for this demo UI.</span>
        </div>
        <div>
          <LockKeyhole size={18} />
          <strong>Asset safety</strong>
          <span>This preview does not lock or move wallet balances.</span>
        </div>
      </div>
    </div>
  );
}

export function WalletPage({
  balances,
  authenticated,
  onSignIn,
}: {
  balances: ApiBalance[];
  authenticated: boolean;
  onSignIn: () => void;
}) {
  const holdings = balances.filter((balance) => Number(balance.totalAmount) > 0);

  return (
    <div className="page-content">
      <PageHeader
        eyebrow="WALLET"
        title="Account balances."
        description="Balances and locked funds are loaded from PostgreSQL."
        action={
          !authenticated && (
            <button className="cta small-cta" onClick={onSignIn}>
              Sign in to view balances
            </button>
          )
        }
      />
      {!authenticated ? (
        <section className="page-card">
          <div className="empty-table">
            <ShieldCheck size={20} />
            <strong>Sign in required</strong>
            <span>Account balances are private.</span>
          </div>
        </section>
      ) : holdings.length === 0 ? (
        <section className="page-card">
          <div className="empty-table">
            <BarChart3 size={20} />
            <strong>No funded balances</strong>
            <span>There are no non-zero asset balances for this account.</span>
          </div>
        </section>
      ) : (
        <section className="page-card">
          <div className="card-title-row">
            <div>
              <h2>Assets</h2>
              <p>{holdings.length} assets with a non-zero total balance.</p>
            </div>
          </div>
          <div className="asset-table wallet-table">
            <div className="table-head">
              <span>Asset</span>
              <span>Total</span>
              <span>Available</span>
              <span>Locked</span>
            </div>
            {holdings.map((balance) => (
              <div className="table-row" key={balance.assetId}>
                <div className="asset-name">
                  <span className="asset-icon">{balance.symbol.slice(0, 1)}</span>
                  <div>
                    <strong>{balance.symbol}</strong>
                    <small>{balance.name}</small>
                  </div>
                </div>
                <span className="mono">{balance.totalAmount}</span>
                <span className="mono">{balance.available}</span>
                <span className="mono">{balance.lockedAmount}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function AuthPage({
  onAuthenticated,
}: {
  onAuthenticated: (user: CurrentUser) => void;
}) {
  const [registering, setRegistering] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setLoading(true);
    try {
      const result = await apiRequest<{ user: CurrentUser }>(
        `/api/auth/${registering ? "register" : "login"}`,
        {
          method: "POST",
          body: JSON.stringify({ username, password }),
        },
      );
      onAuthenticated(result.user);
      setPassword("");
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Unable to authenticate",
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-brand">
        <div className="brand-mark">V</div>
        <strong>VAULTLINE</strong>
        <span>Trade with a clearer edge.</span>
      </div>
      <section className="auth-card">
        <div className="auth-card-head">
          <p className="eyebrow">{registering ? "CREATE ACCOUNT" : "WELCOME BACK"}</p>
          <h1>{registering ? "Create your account." : "Sign in to your terminal."}</h1>
          <p>Account credentials are verified by the exchange backend.</p>
        </div>
        <form onSubmit={submit}>
          <label>
            Email or username
            <input
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              minLength={3}
              maxLength={254}
              required
            />
          </label>
          <label>
            Password
            <input
              type="password"
              autoComplete={registering ? "new-password" : "current-password"}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              minLength={8}
              maxLength={128}
              required
            />
          </label>
          {error && <p className="field-error" role="alert">{error}</p>}
          <button className="cta" type="submit" disabled={loading}>
            {loading ? "Please wait…" : registering ? "Create account" : "Sign in"}
            <ChevronRight size={14} />
          </button>
        </form>
        <p className="auth-foot">
          {registering ? "Already registered?" : "New to VAULTLINE?"}{" "}
          <button
            type="button"
            className="row-action"
            onClick={() => {
              setRegistering((value) => !value);
              setError("");
            }}
          >
            {registering ? "Sign in" : "Create an account"}
          </button>
        </p>
      </section>
      <p className="auth-demo">
        <ShieldCheck size={13} /> Passwords are hashed; the session uses an httpOnly cookie.
      </p>
    </div>
  );
}
