"use client";

import {
  BarChart3,
  ChevronRight,
  LockKeyhole,
  ShieldCheck,
  X,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { apiRequest, saveSessionToken } from "../src/lib/api";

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
  publicId?: string;
  emailVerified?: boolean;
  isAdmin?: boolean;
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

export function HelpButton({ slug, label }: { slug: HelpSlug; label: string }) {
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
  const tradableCount = marketsStatus === "ready" ? markets.length : null;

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
                const tradable = true;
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
            <strong>Futures, P2P, and Earn</strong>
            <p>Margin, escrow, and yield subscriptions use the same account balances.</p>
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
  const rows = markets.map((market) => ({
    symbol: market.symbol,
    baseAsset: market.baseAsset,
    quoteAsset: market.quoteAsset,
    market,
  }));

  return (
    <div className="page-content">
      <PageHeader
        eyebrow="MARKET OVERVIEW"
        title="Available spot markets."
        description="Every active pair returned by the exchange is available to trade."
        action={
          <button
            className="cta small-cta"
            onClick={() => onSelectMarket(markets[0]?.symbol ?? "")}
          >
            Open terminal <ChevronRight size={14} />
          </button>
        }
      />
      <section className="page-card">
        <div className="card-title-row">
          <div>
            <h2>Spot markets</h2>
            <p>Prices, books, and recent trades come from VAULTLINE.</p>
          </div>
        </div>
        {marketsStatus === "error" && (
          <div className="market-api-notice" role="status">
            VAULTLINE markets could not be loaded.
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
            const tradable = marketsStatus === "ready";
            const availability =
              marketsStatus === "error"
                ? "Status unavailable"
                : marketsStatus === "loading"
                  ? "Checking database"
                  : "VAULTLINE spot";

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
                  {row.market.lastPrice
                    ? `${row.market.lastPrice} ${row.quoteAsset}`
                    : "No VAULTLINE trades"}
                </strong>
                <span
                  className={`market-status${tradable ? " is-tradable" : ""}`}
                >
                  {availability}
                </span>
                <span>
                  {`${row.market.pricePrecision} / ${row.market.qtyPrecision}`}
                </span>
                <button
                  className="row-action"
                  onClick={() => onSelectMarket(row.symbol)}
                >
                  Trade <ChevronRight size={13} />
                </button>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

export function WalletPage({
  balances,
  authenticated,
  onSignIn,
  onChanged,
}: {
  balances: ApiBalance[];
  authenticated: boolean;
  onSignIn: () => void;
  onChanged: () => void;
}) {
  const [symbol, setSymbol] = useState("USDT");
  const [amount, setAmount] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [accountPassword, setAccountPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const holdings = balances.filter((balance) => Number(balance.totalAmount) > 0);

  const transfer = async (direction: "deposit" | "withdraw") => {
    setError("");
    setMessage("");
    if (direction === "withdraw" && accountPassword.length < 8) {
      setError("Re-enter your password to remove funds.");
      return;
    }
    try {
      await apiRequest(`/api/balances/${direction}`, {
        method: "POST",
        body: JSON.stringify(
          direction === "withdraw"
            ? { symbol, amount, password: accountPassword }
            : { symbol, amount },
        ),
      });
      setAmount("");
      if (direction === "withdraw") setAccountPassword("");
      setMessage(direction === "deposit" ? "Paper funds added." : "Paper funds removed.");
      onChanged();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Transfer failed");
    }
  };

  const changePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setMessage("");
    if (confirmNewPassword !== newPassword) {
      setError("Re-enter the same new password.");
      return;
    }
    try {
      await apiRequest("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword, confirmPassword: confirmNewPassword }),
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setMessage("Password updated.");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Unable to change password");
    }
  };

  return (
    <div className="page-content">
      <PageHeader
        eyebrow="WALLET"
        title="Account balances."
        description="Paper deposits and withdrawals update the account that places orders."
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
      {authenticated && (
        <section className="page-card">
          <div className="card-title-row">
            <div>
              <h2>Paper funds</h2>
              <p>Add or remove practice balances. Locked funds stay reserved for open orders.</p>
            </div>
          </div>
          <form
            className="auth-card"
            onSubmit={(event) => {
              event.preventDefault();
              void transfer("deposit");
            }}
          >
            <label>
              Asset
              <input value={symbol} onChange={(event) => setSymbol(event.target.value.toUpperCase())} required />
            </label>
            <label>
              Amount
              <input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" required />
            </label>
            <label>
              Re-enter password to remove funds
              <input type="password" autoComplete="current-password" value={accountPassword} onChange={(event) => setAccountPassword(event.target.value)} />
            </label>
            <div className="landing-actions">
              <button className="cta" type="submit">Add paper funds</button>
              <button className="outline-button" type="button" onClick={() => void transfer("withdraw")}>
                Remove paper funds
              </button>
            </div>
          </form>
          <form onSubmit={changePassword}>
            <div className="card-title-row">
              <div>
                <h2>Change password</h2>
                <p>This works while you are signed in, without email.</p>
              </div>
            </div>
            <label>
              Current password
              <input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} minLength={8} required />
            </label>
            <label>
              New password
              <input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} minLength={8} required />
            </label>
            <label>
              Re-enter new password
              <input type="password" value={confirmNewPassword} onChange={(event) => setConfirmNewPassword(event.target.value)} minLength={8} required />
            </label>
            <button className="outline-button" type="submit">Update password</button>
          </form>
          {message && <p>{message}</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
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
  const [resetting, setResetting] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetCode, setResetCode] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setNotice("");
    setLoading(true);
    try {
      if (resetting) {
        if (resetCode) {
          await apiRequest("/api/auth/reset", {
            method: "POST",
            body: JSON.stringify({ username, code: resetCode, newPassword: password }),
          });
          setResetting(false);
          setResetCode("");
          setPassword("");
          setNotice("Password reset. Sign in with the new password.");
          return;
        }
        await apiRequest("/api/auth/forgot", {
          method: "POST",
          body: JSON.stringify({ username }),
        });
        setNotice("If that email is registered, a reset code has been sent.");
        return;
      }
      if (registering && confirmPassword !== password) {
        setError("Re-enter the same password.");
        return;
      }
      const result = await apiRequest<{
        user: CurrentUser;
        token?: string;
      }>(`/api/auth/${registering ? "register" : "login"}`, {
        method: "POST",
        body: JSON.stringify(
          registering ? { username, password, confirmPassword } : { username, password },
        ),
      });
      saveSessionToken(result.token);
      setPassword("");
      setConfirmPassword("");
      onAuthenticated(result.user);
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
          <p className="eyebrow">{resetting ? "RESET PASSWORD" : registering ? "CREATE ACCOUNT" : "WELCOME BACK"}</p>
          <h1>
            {resetting
              ? "Reset your password."
              : registering
                ? "Create your account."
                : "Sign in to your terminal."}
          </h1>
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
          {!resetting && (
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
          )}
          {registering && (
          <label>
            Re-enter password
            <input
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              minLength={8}
              maxLength={128}
              required
            />
          </label>
          )}
          {resetting && (
            <>
              <label>
                Reset code
                <input value={resetCode} onChange={(event) => setResetCode(event.target.value)} />
              </label>
              <label>
                New password
                <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={8} required={Boolean(resetCode)} />
              </label>
            </>
          )}
          {notice && <p>{notice}</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
          <button className="cta" type="submit" disabled={loading}>
            {loading ? "Please wait…" : resetting ? (resetCode ? "Set new password" : "Send reset code") : registering ? "Create account" : "Sign in"}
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
              setResetting(false);
              setError("");
            }}
          >
            {registering ? "Sign in" : "Create an account"}
          </button>
          {!registering && (
            <button
              type="button"
              className="row-action"
              onClick={() => {
                setResetting((value) => !value);
                setError("");
                setNotice("");
              }}
            >
              {resetting ? "Back to sign in" : "Forgot password"}
            </button>
          )}
        </p>
      </section>
      <p className="auth-demo">
        <ShieldCheck size={13} /> The session is stored in this browser and sent with each request.
      </p>
    </div>
  );
}
