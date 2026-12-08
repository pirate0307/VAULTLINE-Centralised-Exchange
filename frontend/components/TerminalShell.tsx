"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import {
  Bell,
  CircleHelp,
  Command,
  LogOut,
  Menu,
  Search,
  Settings,
  SlidersHorizontal,
  Star,
  Wallet,
} from "lucide-react";
import {
  CandlestickSeries,
  ColorType,
  LineSeries,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type Time,
} from "lightweight-charts";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { BRAND } from "../config/brand";
import { BINANCE_ENDPOINTS } from "../src/features/market-feed/config/endpoints";
import {
  apiRequest,
  clearSessionToken,
  invalidateApiBaseUrl,
  resolveWebSocketUrl,
} from "../src/lib/api";
import {
  AuthPage,
  HomePage,
  MarketsPage,
  WalletPage,
  type ApiBalance,
  type ApiMarket,
  type CurrentUser,
} from "./ProductPages";
import { AdminPage, EarnPage, FuturesPage, P2PPage } from "./PlatformPages";

type PageName =
  | "Home"
  | "Markets"
  | "Trade"
  | "Futures"
  | "P2P"
  | "Earn"
  | "Wallet"
  | "Admin"
  | "Auth";
type AuthReturnPage = Exclude<PageName, "Auth">;

const navItems: AuthReturnPage[] = [
  "Home",
  "Markets",
  "Trade",
  "Futures",
  "P2P",
  "Earn",
  "Wallet",
];

const locationPages: PageName[] = [
  "Home",
  "Markets",
  "Trade",
  "Futures",
  "P2P",
  "Earn",
  "Wallet",
  "Admin",
  "Auth",
];

function encodeMarketSymbol(symbol: string): string {
  const [base, quote] = symbol.split("/");
  return quote ? `${base}-${quote}` : encodeURIComponent(symbol);
}

function decodeMarketSymbol(value: string): string {
  const decoded = decodeURIComponent(value);
  const divider = decoded.indexOf("-");
  if (divider === -1) return decoded;
  return `${decoded.slice(0, divider)}/${decoded.slice(divider + 1)}`;
}

function readLocationState(): { page: PageName; symbol: string | null } {
  const raw = window.location.hash.replace(/^#/, "");
  if (!raw || raw.toLowerCase() === "home") return { page: "Home", symbol: null };
  const [pagePart, symbolPart] = raw.split("/");
  const page = locationPages.find(
    (item) => item.toLowerCase() === pagePart.toLowerCase(),
  );
  return {
    page: page ?? "Home",
    symbol: symbolPart ? decodeMarketSymbol(symbolPart) : null,
  };
}

function locationHash(page: PageName, symbol: string): string {
  if (page === "Home") return "";
  if (page === "Trade") return `#trade/${encodeMarketSymbol(symbol)}`;
  return `#${page.toLowerCase()}`;
}

type DepthLevel = {
  orderId?: string;
  price: string;
  totalQty: string;
  userId?: string;
};
type OrderBookSnapshot = {
  marketId: number | string;
  symbol: string;
  bids: DepthLevel[];
  asks: DepthLevel[];
};
type ApiTrade = {
  price: string;
  quantity: string;
  executed_at: string;
  buyerId?: string;
  sellerId?: string;
};

function comparePriceDesc(left: string, right: string): number {
  const leftPrice = Number(left);
  const rightPrice = Number(right);
  if (!Number.isFinite(leftPrice) || !Number.isFinite(rightPrice) || leftPrice === rightPrice) {
    return 0;
  }
  return rightPrice > leftPrice ? 1 : -1;
}
type ApiOrder = {
  id: number;
  market_id: number;
  market_symbol: string;
  side: "BUY" | "SELL";
  type: "LIMIT" | "MARKET";
  price: string;
  qty: string;
  quote_amount?: string | null;
  filled_qty: string;
  status: string;
};
type OrderList = { success: boolean; orders: ApiOrder[] };
type ReferenceCandle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
};
type AppNotification = {
  id: number;
  text: string;
  at: number;
  unread: boolean;
};

const referenceRestHosts = [...BINANCE_ENDPOINTS.rest].sort(
  (left, right) => Number(left.includes("binance.com")) - Number(right.includes("binance.com")),
);
const referenceSocketHosts = [...BINANCE_ENDPOINTS.websocket].sort(
  (left, right) => Number(left.includes("binance.com")) - Number(right.includes("binance.com")),
);

function referenceSymbol(symbol: string): string {
  return symbol.replace("/", "").toUpperCase();
}

async function fetchReference(path: string): Promise<Response | null> {
  try {
    return await Promise.any(
      referenceRestHosts.map(async (host) => {
        const response = await fetch(`${host}${path}`, {
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error(String(response.status));
        return response;
      }),
    );
  } catch {
    return null;
  }
}

const positiveDecimalField = z
  .string()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/, "Enter a valid decimal amount")
  .refine((value) => Number(value) > 0, "Enter an amount greater than zero");
const orderPriceSchema = z
  .string()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/, "Enter a valid decimal price")
  .refine((value) => Number(value) > 0, "Enter a price greater than zero");
const orderSchema = z.object({
  price: z.string().optional(),
  amount: positiveDecimalField,
});
type OrderValues = z.infer<typeof orderSchema>;
type HistoryTab = "Open orders" | "Order history" | "Trade history" | "Assets";

function compactAmount(value: string | null | undefined): string {
  if (!value) return "0";
  return value.includes(".")
    ? value.replace(/0+$/, "").replace(/\.$/, "")
    : value;
}

function orderAssets(order: ApiOrder): { base: string; quote: string } {
  const [base = "", quote = ""] = (order.market_symbol ?? "").split("/");
  return { base, quote };
}

function formatPricePrecision(value: string, precision: number): string {
  const [whole, fraction = ""] = value.split(".");
  if (precision === 0) return whole;
  return `${whole}.${fraction.slice(0, precision).padEnd(precision, "0")}`;
}

function Chart({
  symbol,
  trades,
  onExternalPrice,
}: {
  symbol: string;
  trades: ApiTrade[];
  onExternalPrice: (price: string | null) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const executionSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const fittedSymbolRef = useRef("");
  const statusRef = useRef("");
  const [referenceClose, setReferenceClose] = useState<number | null>(null);
  const [sourceStatus, setSourceStatus] = useState("connecting");

  const markStatus = (next: string) => {
    if (statusRef.current === next) return;
    statusRef.current = next;
    setSourceStatus(next);
  };

  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#637e70",
        fontFamily: "DM Mono",
      },
      grid: {
        vertLines: { color: "#eee8df" },
        horzLines: { color: "#eee8df" },
      },
      rightPriceScale: { borderColor: "#e5ddd2" },
      timeScale: { borderColor: "#e5ddd2", timeVisible: true },
      crosshair: {
        vertLine: { color: "#238263" },
        horzLine: { color: "#238263" },
      },
    });
    const series = chart.addSeries(CandlestickSeries, {
      upColor: "#238263",
      downColor: "#c45148",
      borderVisible: false,
      wickUpColor: "#238263",
      wickDownColor: "#c45148",
      priceLineVisible: true,
    });
    const executionSeries = chart.addSeries(LineSeries, {
      color: "#f0ad3e",
      lineVisible: false,
      pointMarkersVisible: true,
      lineWidth: 1,
      pointMarkersRadius: 4,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    chartRef.current = chart;
    seriesRef.current = series;
    executionSeriesRef.current = executionSeries;
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      executionSeriesRef.current = null;
    };
  }, []);

  useEffect(() => {
    let stopped = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let hostIndex = 0;
    let publishedAt = 0;
    const pair = referenceSymbol(symbol);
    fittedSymbolRef.current = "";
    setReferenceClose(null);
    markStatus("connecting");

    const publish = (close: number) => {
      const now = Date.now();
      if (publishedAt !== 0 && now - publishedAt < 2000) return;
      publishedAt = now;
      onExternalPrice(String(close));
    };

    const draw = (candles: ReferenceCandle[]) => {
      if (!seriesRef.current || candles.length === 0) return;
      seriesRef.current.setData(
        candles.map((candle) => ({
          time: candle.time as Time,
          open: candle.open,
          high: candle.high,
          low: candle.low,
          close: candle.close,
        })),
      );
      if (fittedSymbolRef.current !== symbol) {
        chartRef.current?.timeScale().fitContent();
        fittedSymbolRef.current = symbol;
      }
      const close = candles[candles.length - 1].close;
      setReferenceClose(close);
      publish(close);
    };

    const load = async () => {
      const response = await fetchReference(
        `/api/v3/klines?symbol=${pair}&interval=1m&limit=240`,
      );
      if (stopped || !response) {
        if (!stopped) {
          markStatus("reference unavailable");
          onExternalPrice(null);
        }
        return false;
      }
      const rows = (await response.json()) as Array<
        [number, string, string, string, string, ...unknown[]]
      >;
      if (stopped || !Array.isArray(rows)) return false;
      const candles = rows
        .map((row) => ({
          time: Math.floor(Number(row[0]) / 1000),
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
        }))
        .filter((candle) =>
          [candle.time, candle.open, candle.high, candle.low, candle.close].every(
            Number.isFinite,
          ),
        );
      if (candles.length === 0) {
        markStatus("reference unavailable");
        return false;
      }
      draw(candles);
      markStatus("Binance 1m");
      return true;
    };

    const connect = () => {
      if (stopped) return;
      const host = referenceSocketHosts[hostIndex % referenceSocketHosts.length];
      socket = new WebSocket(`${host}/ws/${pair.toLowerCase()}@kline_1m`);
      socket.onmessage = (event) => {
        if (!seriesRef.current) return;
        try {
          const payload = JSON.parse(String(event.data)) as {
            k?: { t: number; o: string; h: string; l: string; c: string };
          };
          const kline = payload.k;
          if (!kline) return;
          const candle = {
            time: Math.floor(kline.t / 1000) as Time,
            open: Number(kline.o),
            high: Number(kline.h),
            low: Number(kline.l),
            close: Number(kline.c),
          };
          if (![candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)) return;
          seriesRef.current.update(candle);
          publish(candle.close);
          markStatus("Binance 1m · live");
        } catch {
          /* ignore a malformed reference tick */
        }
      };
      socket.onclose = () => {
        if (stopped) return;
        hostIndex += 1;
        reconnectTimer = setTimeout(connect, 1500);
      };
    };

    void load().then((ready) => {
      if (ready && !stopped) connect();
    });

    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [symbol, onExternalPrice]);

  useEffect(() => {
    if (!executionSeriesRef.current) return;
    if (referenceClose === null) {
      executionSeriesRef.current.setData([]);
      return;
    }
    const low = referenceClose * 0.85;
    const high = referenceClose * 1.15;
    const pointsBySecond = new Map<number, { time: Time; value: number }>();
    for (const trade of trades) {
      const timestamp = Math.floor(new Date(trade.executed_at).getTime() / 1000);
      const value = Number(trade.price);
      if (
        Number.isFinite(timestamp) &&
        Number.isFinite(value) &&
        value >= low &&
        value <= high
      ) {
        pointsBySecond.set(timestamp, { time: timestamp as Time, value });
      }
    }
    executionSeriesRef.current.setData([...pointsBySecond.values()]);
  }, [referenceClose, trades]);

  return (
    <>
      <div
        ref={containerRef}
        className="real-chart"
        aria-label={`${symbol} reference chart`}
      />
      <div className="chart-mode-note">
        {sourceStatus}
      </div>
      <div className="chart-trade-legend">
        <i /> VAULTLINE fills near the reference price
      </div>
    </>
  );
}

export function TerminalShell() {
  const [activePage, setActivePage] = useState<PageName>("Home");
  const [postAuthPage, setPostAuthPage] =
    useState<AuthReturnPage>("Trade");
  const [side, setSide] = useState<"BUY" | "SELL">("BUY");
  const [orderType, setOrderType] = useState<"LIMIT" | "MARKET">("LIMIT");
  const [percentage, setPercentage] = useState(25);
  const [notice, setNotice] = useState("");
  const [pageError, setPageError] = useState("");
  const [loading, setLoading] = useState(false);
  const [markets, setMarkets] = useState<ApiMarket[]>([]);
  const [marketsStatus, setMarketsStatus] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [chartSymbol, setChartSymbol] = useState("BTC/USDT");
  const chartSymbolRef = useRef("BTC/USDT");
  const pageRef = useRef(activePage);
  const symbolRef = useRef(chartSymbol);
  const appliedHash = useRef<string | null>(null);
  pageRef.current = activePage;
  symbolRef.current = chartSymbol;

  useLayoutEffect(() => {
    const stored = readLocationState();
    appliedHash.current = window.location.hash;
    if (stored.symbol) {
      chartSymbolRef.current = stored.symbol;
      setChartSymbol(stored.symbol);
    }
    setActivePage(stored.page);
    const onHashChange = () => {
      const next = readLocationState();
      if (next.symbol) {
        chartSymbolRef.current = next.symbol;
        setChartSymbol(next.symbol);
      }
      setActivePage(next.page);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (appliedHash.current === null) return;
    if (appliedHash.current !== "synced") {
      const stored = readLocationState();
      if (pageRef.current !== stored.page) return;
      if (stored.symbol && symbolRef.current !== stored.symbol) return;
      appliedHash.current = "synced";
    }
    const hash = locationHash(pageRef.current, symbolRef.current);
    if (window.location.hash === hash) return;
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${window.location.search}${hash}`,
    );
  }, [activePage, chartSymbol]);
  const [externalPrice, setExternalPrice] = useState<string | null>(null);
  const [selectedMarketId, setSelectedMarketId] = useState("");
  const [orderBook, setOrderBook] = useState<OrderBookSnapshot>({
    marketId: "",
    symbol: "",
    bids: [],
    asks: [],
  });
  const [trades, setTrades] = useState<ApiTrade[]>([]);
  const [balances, setBalances] = useState<ApiBalance[]>([]);
  const [openOrders, setOpenOrders] = useState<ApiOrder[]>([]);
  const [orderHistory, setOrderHistory] = useState<ApiOrder[]>([]);
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [accountPassword, setAccountPassword] = useState("");
  const [referencePrices, setReferencePrices] = useState<Record<string, string>>({});
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const notificationId = useRef(1);
  const askListRef = useRef<HTMLDivElement>(null);
  const utilityRef = useRef<HTMLDivElement>(null);
  const [historyTab, setHistoryTab] = useState<HistoryTab>("Open orders");
  const [connection, setConnection] = useState("connecting");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [liveVersion, setLiveVersion] = useState(0);
  const navigateToPage = (page: AuthReturnPage) => {
    if (page === "Trade" && !user) {
      setPostAuthPage("Trade");
      setActivePage("Auth");
      return;
    }
    setActivePage(page);
  };
  const openSignIn = (returnPage: AuthReturnPage) => {
    setPostAuthPage(returnPage);
    setActivePage("Auth");
  };
  const {
    register,
    handleSubmit,
    setValue,
    setError,
    resetField,
    getValues,
    watch,
    formState: { errors },
  } = useForm<OrderValues>({
    resolver: zodResolver(orderSchema),
    defaultValues: { price: "", amount: "" },
  });

  const selectedMarket = markets.find(
    (market) => String(market.marketId) === selectedMarketId,
  );
  const chartBaseAsset = chartSymbol.split("/")[0];
  const chartQuoteAsset = chartSymbol.split("/")[1];
  const isTradableMarket = Boolean(
    selectedMarket && selectedMarket.symbol === chartSymbol,
  );
  const tradingUnavailableMessage =
    marketsStatus === "loading"
      ? "Loading active VAULTLINE markets. Trading is temporarily unavailable."
      : marketsStatus === "error"
        ? "VAULTLINE market data is unavailable. Check the API connection."
        : `${chartSymbol} requires an active VAULTLINE market before trading.`;
  const bookUnavailableMessage =
    marketsStatus === "loading"
      ? "Waiting for market data."
      : marketsStatus === "error"
        ? "VAULTLINE markets could not be loaded. Check the API connection."
        : selectedMarket
          ? `No resting orders are currently available for ${chartSymbol}.`
          : `No active VAULTLINE market is configured for ${chartSymbol}.`;
  const price = watch("price") ?? "";
  const amount = watch("amount") ?? "";
  const numericTotal =
    orderType === "MARKET" && side === "BUY"
      ? Number(amount)
      : Number(price) * Number(amount);
  const baseBalance = balances.find(
    (balance) => balance.symbol === selectedMarket?.baseAsset,
  );
  const quoteBalance = balances.find(
    (balance) => balance.symbol === selectedMarket?.quoteAsset,
  );
  const availableBalance =
    side === "BUY" ? quoteBalance?.available : baseBalance?.available;
  const marketTrades = isTradableMarket ? trades : [];
  const openOrdersForMarket = [...openOrders].sort((left, right) => {
    const leftHere = String(left.market_id) === selectedMarketId ? 0 : 1;
    const rightHere = String(right.market_id) === selectedMarketId ? 0 : 1;
    return leftHere - rightHere;
  });

  useEffect(() => {
    let active = true;
    apiRequest<{ user: CurrentUser }>("/api/auth/me")
      .then(({ user: currentUser }) => {
        if (active) setUser(currentUser);
      })
      .catch((error: unknown) => {
        if (
          active &&
          error instanceof Error &&
          error.message !== "Authentication required" &&
          !error.message.includes("authentication token")
        ) {
          setPageError(error.message);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    setMarketsStatus("loading");
    apiRequest<{ markets: ApiMarket[] }>("/api/public/markets")
      .then(({ markets: nextMarkets }) => {
        if (!active) return;
        setMarkets(nextMarkets);
        setMarketsStatus("ready");
        setPageError("");
        const desiredSymbol = chartSymbolRef.current;
        const matchingMarket = nextMarkets.find(
          (market) => market.symbol === desiredSymbol,
        ) ?? nextMarkets[0];
        if (matchingMarket && matchingMarket.symbol !== desiredSymbol) {
          chartSymbolRef.current = matchingMarket.symbol;
          setChartSymbol(matchingMarket.symbol);
        }
        setSelectedMarketId((current) => {
          const currentMarket = nextMarkets.find(
            (market) => String(market.marketId) === current,
          );
          if (currentMarket?.symbol === desiredSymbol) return current;
          return matchingMarket ? String(matchingMarket.marketId) : "";
        });
      })
      .catch((error: unknown) => {
        if (active) {
          setMarketsStatus("error");
          setPageError(
            error instanceof Error ? error.message : "Unable to load markets",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [refreshVersion]);

  useEffect(() => {
    if (markets.length === 0) return;
    let stopped = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let hostIndex = 0;
    const streams = markets
      .map((market) => `${referenceSymbol(market.symbol).toLowerCase()}@miniTicker`)
      .join("/");

    const connect = () => {
      if (stopped) return;
      const host = referenceSocketHosts[hostIndex % referenceSocketHosts.length];
      socket = new WebSocket(`${host}/stream?streams=${streams}`);
      socket.onmessage = (event) => {
        try {
          const payload = JSON.parse(String(event.data)) as {
            data?: { s?: string; c?: string };
          };
          const symbol = payload.data?.s;
          const price = payload.data?.c;
          if (!symbol || !price) return;
          setReferencePrices((current) =>
            current[symbol] === price ? current : { ...current, [symbol]: price },
          );
        } catch {
          /* ignore a malformed ticker */
        }
      };
      socket.onclose = () => {
        if (stopped) return;
        hostIndex += 1;
        reconnectTimer = setTimeout(connect, 2000);
      };
    };

    connect();
    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [markets]);

  useEffect(() => {
    const text = notice.trim();
    if (!text) return;
    setNotifications((current) => [
      { id: notificationId.current++, text, at: Date.now(), unread: true },
      ...current,
    ].slice(0, 20));
  }, [notice]);

  useEffect(() => {
    const text = pageError.trim();
    if (!text) return;
    setNotifications((current) => [
      { id: notificationId.current++, text, at: Date.now(), unread: true },
      ...current,
    ].slice(0, 20));
  }, [pageError]);

  useEffect(() => {
    if (connection !== "connected" && connection !== "reconnecting") return;
    const text = connection === "connected"
      ? "Market WebSocket connected."
      : "Market WebSocket is reconnecting.";
    setNotifications((current) => {
      if (current[0]?.text === text) return current;
      return [
        { id: notificationId.current++, text, at: Date.now(), unread: true },
        ...current,
      ].slice(0, 20);
    });
  }, [connection]);

  useEffect(() => {
    if (!searchOpen && !notificationsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!utilityRef.current?.contains(event.target as Node)) {
        setSearchOpen(false);
        setNotificationsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSearchOpen(false);
        setNotificationsOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [searchOpen, notificationsOpen]);

  useEffect(() => {
    if (!selectedMarketId) {
      setOrderBook({ marketId: "", symbol: "", bids: [], asks: [] });
      setTrades([]);
      return;
    }
    let active = true;
    Promise.all([
      apiRequest<OrderBookSnapshot>(
        `/api/public/orderbook/${selectedMarketId}`,
      ),
      apiRequest<{ trades: ApiTrade[] }>(
        `/api/public/trades/${selectedMarketId}`,
      ),
    ])
      .then(([book, tradeResult]) => {
        if (!active) return;
        setOrderBook(book);
        setTrades(tradeResult.trades);
        setPageError("");
      })
      .catch((error: unknown) => {
        if (active) {
          setPageError(
            error instanceof Error
              ? error.message
              : "Unable to load market data",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [selectedMarketId, refreshVersion, liveVersion]);

  useEffect(() => {
    const node = askListRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [orderBook.asks, selectedMarketId]);

  useEffect(() => {
    if (!user) {
      setBalances([]);
      setOpenOrders([]);
      setOrderHistory([]);
      return;
    }

    let active = true;
    Promise.all([
      apiRequest<{ balances: ApiBalance[] }>("/api/balances"),
      apiRequest<OrderList>("/api/orders/open"),
      apiRequest<OrderList>("/api/orders/history"),
    ])
      .then(([balanceResult, openResult, historyResult]) => {
        if (!active) return;
        setBalances(balanceResult.balances);
        setOpenOrders(openResult.orders);
        setOrderHistory(historyResult.orders);
      })
      .catch((error: unknown) => {
        if (active) {
          setPageError(
            error instanceof Error
              ? error.message
              : "Unable to load account data",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [user, refreshVersion, liveVersion]);

  useEffect(() => {
    if (!user) return;
    const timer = setInterval(() => {
      setLiveVersion((version) => version + 1);
    }, 5000);
    return () => clearInterval(timer);
  }, [user]);

  useEffect(() => {
    if (!selectedMarketId) {
      setConnection("not connected");
      return;
    }
    let stopped = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let retries = 0;

    const connect = () => {
      if (stopped) return;
      setConnection("connecting");
      void (async () => {
        try {
          const websocketUrl = await resolveWebSocketUrl();
          if (stopped) return;
          socket = new WebSocket(websocketUrl);
          socket.onopen = () => {
            retries = 0;
            setConnection("connected");
          };
          socket.onmessage = (message) => {
            try {
              const event = JSON.parse(String(message.data)) as {
                type?: string;
                data?: OrderBookSnapshot & {
                  orderId?: string;
                };
              };
              const eventMarketId = String(event.data?.marketId ?? "");
              if (
                event.type === "ORDERBOOK_SNAPSHOT" &&
                event.data &&
                eventMarketId === selectedMarketId
              ) {
                setLiveVersion((version) => version + 1);
              }
              if (
                (event.type === "TRADE_EXECUTED" ||
                  event.type === "ORDER_CANCELLED" ||
                  event.type === "MARKET_ORDER_COMPLETED") &&
                eventMarketId === selectedMarketId
              ) {
                setLiveVersion((version) => version + 1);
              }
            } catch (error) {
              console.error("Invalid exchange WebSocket message:", error);
            }
          };
          socket.onerror = () => setConnection("reconnecting");
          socket.onclose = () => {
            if (stopped) return;
            invalidateApiBaseUrl();
            setConnection("reconnecting");
            const delay = Math.min(15000, 1000 * 2 ** retries++);
            reconnectTimer = setTimeout(() => void connect(), delay);
          };
        } catch (error) {
          if (stopped) return;
          console.error("Could not resolve the exchange WebSocket:", error);
          setConnection("reconnecting");
          const delay = Math.min(15000, 1000 * 2 ** retries++);
          reconnectTimer = setTimeout(() => void connect(), delay);
        }
      })();
    };

    connect();
    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [selectedMarketId]);

  useEffect(() => {
    const selectReferencePrice = (event: Event) => {
      if (selectedMarket?.symbol !== "BTC/USDT") return;
      const customEvent = event as CustomEvent<{ price?: string }>;
      if (customEvent.detail?.price) {
        setValue(
          "price",
          formatPricePrecision(
            customEvent.detail.price,
            selectedMarket.pricePrecision,
          ),
          { shouldDirty: true, shouldValidate: true },
        );
        setNotice("VAULTLINE price copied into the limit price.");
      }
    };
    window.addEventListener("market-feed:select-price", selectReferencePrice);
    return () =>
      window.removeEventListener(
        "market-feed:select-price",
        selectReferencePrice,
      );
  }, [selectedMarket, setValue]);

  const refreshAccount = () =>
    setRefreshVersion((version) => version + 1);

  const placeOrder = async (values: OrderValues) => {
    if (!isTradableMarket || !selectedMarket) {
      setNotice(tradingUnavailableMessage);
      return;
    }
    if (!user) {
      setPostAuthPage("Trade");
      setActivePage("Auth");
      setNotice("Sign in before placing an order.");
      return;
    }
    let limitPrice: string | null = null;
    if (orderType === "LIMIT") {
      const priceResult = orderPriceSchema.safeParse(values.price);
      if (!priceResult.success) {
        setError("price", {
          type: "validate",
          message: priceResult.error.issues[0]?.message ?? "Enter a valid price",
        });
        return;
      }
      limitPrice = priceResult.data;
    }

    setLoading(true);
    setNotice("");
    try {
      const payload =
        orderType === "MARKET"
          ? side === "BUY"
            ? {
                marketId: selectedMarket.marketId,
                quoteAmount: values.amount,
                side,
                type: "MARKET",
              }
            : {
                marketId: selectedMarket.marketId,
                qty: values.amount,
                side,
                type: "MARKET",
              }
          : {
              marketId: selectedMarket.marketId,
              price: limitPrice,
              qty: values.amount,
              side,
              type: "LIMIT",
            };
      const result = await apiRequest<{
        message: string;
        orderId: string;
        symbol: string;
      }>("/api/orders", {
        method: "POST",
        body: JSON.stringify({ ...payload, password: accountPassword }),
      });
      setNotice(`${result.message} · Order ${result.orderId}`);
      setAccountPassword("");
      refreshAccount();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unable to place order";
      setNotice(message);
      if (message.toLowerCase().includes("authentication")) {
        setPostAuthPage("Trade");
        setActivePage("Auth");
      }
    } finally {
      setLoading(false);
    }
  };

  const cancelOrder = async (orderId: number) => {
    setNotice("");
    try {
      await apiRequest(`/api/orders/${orderId}`, { method: "DELETE" });
      setNotice(`Cancellation requested for order ${orderId}.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to cancel order");
    }
  };

  const logout = async () => {
    clearSessionToken();
    setUser(null);
    setActivePage("Home");
    try {
      await apiRequest("/api/auth/logout", { method: "POST" });
      setNotice("Signed out.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Signed out on this browser.");
    }
  };

  const fillFromBook = (bookPrice: string) => {
    setValue(
      "price",
      formatPricePrecision(bookPrice, selectedMarket?.pricePrecision ?? 2),
      { shouldDirty: true, shouldValidate: true },
    );
    setNotice(`Price ${bookPrice} loaded from the VAULTLINE order book.`);
  };

  const setOrderPercentage = (value: number) => {
    setPercentage(value);
    const available = Number(availableBalance ?? "0");
    if (!Number.isFinite(available) || !selectedMarket) return;
    const fraction = (available * value) / 100;
    const amountValue =
      side === "BUY" && !(orderType === "MARKET")
        ? fraction / Number(getValues("price") || "0")
        : fraction;
    const amountPrecision =
      orderType === "MARKET" && side === "BUY"
        ? 8
        : selectedMarket.qtyPrecision;
    if (Number.isFinite(amountValue) && amountValue > 0) {
      setValue(
        "amount",
        amountValue.toFixed(amountPrecision),
        { shouldValidate: true },
      );
    }
  };

  const selectChartMarket = (symbol: string) => {
    chartSymbolRef.current = symbol;
    setChartSymbol(symbol);
    setExternalPrice(null);
    resetField("price");
    resetField("amount");
    const activeMarket = markets.find((market) => market.symbol === symbol);
    setSelectedMarketId(
      activeMarket ? String(activeMarket.marketId) : "",
    );
    setNotice(activeMarket ? "" : `${symbol} is not an active VAULTLINE market.`);
  };

  const selectMarket = (marketId: number) => {
    const market = markets.find((item) => item.marketId === marketId);
    if (!market) return;
    selectChartMarket(market.symbol);
    navigateToPage("Trade");
  };

  const submitOrder = (event: FormEvent<HTMLFormElement>) => {
    if (!isTradableMarket) {
      event.preventDefault();
      setNotice(tradingUnavailableMessage);
      return;
    }
    void handleSubmit(placeOrder)(event);
  };

  const renderHistory = () => {
    if (historyTab === "Open orders") {
      return openOrdersForMarket.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon"><Menu size={18} /></div>
          <strong>No open orders</strong>
          <p>Open orders from this account will appear here.</p>
        </div>
      ) : (
        <div className="open-order-list">
          {openOrdersForMarket.map((order) => {
            const assets = orderAssets(order);
            return (
            <div className="open-order" key={order.id}>
              <span className={order.side === "BUY" ? "positive" : "negative"}>
                {order.side}
              </span>
              <span>
                {user?.publicId ? `${user.publicId} · ` : ""}
                {order.market_symbol ? `${order.market_symbol} · ` : ""}
                {order.type === "MARKET"
                  ? `${compactAmount(order.filled_qty)} ${assets.base} · Market`
                  : `${compactAmount(order.filled_qty)} / ${compactAmount(order.qty)} ${assets.base} @ ${compactAmount(order.price)} ${assets.quote}`}
              </span>
              <button onClick={() => void cancelOrder(order.id)}>Cancel</button>
            </div>
            );
          })}
        </div>
      );
    }

    if (historyTab === "Order history") {
      const marketOrders = [...orderHistory].sort((left, right) => {
        const leftHere = String(left.market_id) === selectedMarketId ? 0 : 1;
        const rightHere = String(right.market_id) === selectedMarketId ? 0 : 1;
        return leftHere - rightHere;
      });
      return marketOrders.length === 0 ? (
        <div className="empty-state">
          <strong>No order history</strong>
          <p>Completed and cancelled orders will appear here.</p>
        </div>
      ) : (
        <div className="open-order-list">
          {marketOrders.map((order) => {
            const assets = orderAssets(order);
            return (
            <div className="open-order" key={order.id}>
              <span className={order.side === "BUY" ? "positive" : "negative"}>
                {order.side}
              </span>
              <span>
                {order.market_symbol ? `${order.market_symbol} · ` : ""}
                {order.type === "MARKET"
                  ? `${compactAmount(order.filled_qty)} ${assets.base} · Market${order.side === "BUY" && order.quote_amount ? ` · Budget ${compactAmount(order.quote_amount)} ${assets.quote}` : ""}`
                  : `${compactAmount(order.filled_qty)} / ${compactAmount(order.qty)} ${assets.base} @ ${compactAmount(order.price)} ${assets.quote}`}
              </span>
              <strong>{order.status}</strong>
            </div>
            );
          })}
        </div>
      );
    }

    if (historyTab === "Trade history") {
      return marketTrades.length === 0 ? (
        <div className="empty-state">
          <strong>No executed trades</strong>
          <p>Completed trades from every account on this market appear here.</p>
        </div>
      ) : (
        <div className="recent-trades">
          {marketTrades.map((trade, index) => (
            <div key={`${trade.executed_at}-${index}`}>
              <span>{compactAmount(trade.price)}</span>
              <span>{compactAmount(trade.quantity)}</span>
              <span>
                {trade.buyerId || "--------"} / {trade.sellerId || "--------"}
              </span>
            </div>
          ))}
        </div>
      );
    }

    return balances.length === 0 ? (
      <div className="empty-state">
        <strong>{user ? "No balances found" : "Sign in to view assets"}</strong>
        <p>Balances are read from your authenticated account.</p>
      </div>
    ) : (
      <div className="open-order-list">
        {balances.map((balance) => (
          <div className="open-order" key={balance.assetId}>
            <strong>{balance.symbol}</strong>
            <span>Available {compactAmount(balance.available)}</span>
            <span>Locked {compactAmount(balance.lockedAmount)}</span>
          </div>
        ))}
      </div>
    );
  };

  const renderPage = () => {
    if (activePage === "Home") {
      return (
        <HomePage
          markets={markets}
          marketsStatus={marketsStatus}
          pageError={pageError}
          authenticated={Boolean(user)}
          onStartTrading={() => navigateToPage("Trade")}
          onSelectMarket={(symbol) => {
            selectChartMarket(symbol);
            navigateToPage("Trade");
          }}
          onViewMarkets={() => navigateToPage("Markets")}
          onRetryMarkets={refreshAccount}
        />
      );
    }
    if (activePage === "Markets") {
      return (
        <MarketsPage
          markets={markets}
          marketsStatus={marketsStatus}
          onSelectMarket={(symbol) => {
            selectChartMarket(symbol);
            navigateToPage("Trade");
          }}
        />
      );
    }
    if (activePage === "Futures") {
      return (
        <FuturesPage
          markets={markets}
          authenticated={Boolean(user)}
          onSignIn={() => openSignIn("Futures")}
        />
      );
    }
    if (activePage === "P2P") {
      return (
        <P2PPage
          authenticated={Boolean(user)}
          userId={user?.id}
          onSignIn={() => openSignIn("P2P")}
        />
      );
    }
    if (activePage === "Earn") {
      return (
        <EarnPage
          authenticated={Boolean(user)}
          onSignIn={() => openSignIn("Earn")}
        />
      );
    }
    if (activePage === "Admin") return <AdminPage />;
    if (activePage === "Wallet") {
      return (
        <WalletPage
          balances={balances}
          authenticated={Boolean(user)}
          onSignIn={() => openSignIn("Wallet")}
          onChanged={refreshAccount}
        />
      );
    }
    if (activePage === "Auth") {
      return (
        <AuthPage
          onAuthenticated={(authenticatedUser) => {
            setUser(authenticatedUser);
            setActivePage(postAuthPage);
            setPostAuthPage("Trade");
            refreshAccount();
            setNotice(`Signed in as ${authenticatedUser.username}.`);
          }}
        />
      );
    }
    return null;
  };

  const bookAsks = [...orderBook.asks].sort((left, right) =>
    comparePriceDesc(left.price, right.price),
  );
  const bookBids = [...orderBook.bids].sort((left, right) =>
    comparePriceDesc(left.price, right.price),
  );
  const bestAsk = bookAsks.at(-1);
  const bestBid = bookBids[0];
  const spread =
    bestAsk && bestBid
      ? Number(bestAsk.price) - Number(bestBid.price)
      : null;
  const searchText = searchQuery.trim().toLowerCase();
  const searchablePages: AuthReturnPage[] = [
    "Home",
    "Markets",
    "Trade",
    "Futures",
    "P2P",
    "Earn",
    "Wallet",
    ...(user?.isAdmin ? (["Admin"] as const) : []),
  ];
  const pageHits = searchablePages.filter(
    (page) => !searchText || page.toLowerCase().includes(searchText),
  );
  const marketHits = markets.filter((market) => {
    if (!searchText) return true;
    return (
      market.symbol.toLowerCase().includes(searchText) ||
      market.baseAsset.toLowerCase().includes(searchText)
    );
  });
  const unreadCount = notifications.filter((item) => item.unread).length;

  return (
    <>
    <main className={`app-shell${activePage === "Home" ? " home-shell" : ""}`}>
      <header className="topbar">
        <button
          className="brand-lockup brand-button"
          onClick={() => navigateToPage("Home")}
        >
          <div className="brand-mark">V</div>
          <span>{BRAND.name}</span>
        </button>
        <nav className="primary-nav" aria-label="Primary navigation">
          {navItems.map((item) => (
            <button
              className={item === activePage ? "selected" : ""}
              onClick={() => navigateToPage(item)}
              key={item}
            >
              {item}
            </button>
          ))}
          {user?.isAdmin && (
            <button
              className={activePage === "Admin" ? "selected" : ""}
              onClick={() => navigateToPage("Admin")}
            >
              Admin
            </button>
          )}
        </nav>
        <div className="top-actions" ref={utilityRef}>
          <div className="utility-anchor">
            <button
              className="icon-button"
              aria-label="Search"
              aria-expanded={searchOpen}
              onClick={() => {
                setSearchOpen((open) => !open);
                setNotificationsOpen(false);
              }}
            >
              <Search size={16} />
            </button>
            {searchOpen && (
              <div className="utility-pop" role="dialog" aria-label="Search">
                <h2>Search</h2>
                <input
                  autoFocus
                  value={searchQuery}
                  placeholder="Market or page"
                  aria-label="Search markets and pages"
                  onChange={(event) => setSearchQuery(event.target.value)}
                />
                {marketHits.length === 0 && pageHits.length === 0 && (
                  <p className="utility-empty">No matches.</p>
                )}
                {marketHits.map((market) => (
                  <button
                    className="utility-hit"
                    type="button"
                    key={market.marketId}
                    onClick={() => {
                      selectMarket(market.marketId);
                      setSearchOpen(false);
                      setSearchQuery("");
                    }}
                  >
                    <span>{market.symbol}</span>
                    <small>
                      {referencePrices[referenceSymbol(market.symbol)]
                        ? compactAmount(referencePrices[referenceSymbol(market.symbol)])
                        : "Spot market"}
                    </small>
                  </button>
                ))}
                {pageHits.map((page) => (
                  <button
                    className="utility-hit"
                    type="button"
                    key={page}
                    onClick={() => {
                      navigateToPage(page);
                      setSearchOpen(false);
                    }}
                  >
                    <span>{page}</span>
                    <small>Page</small>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="utility-anchor">
            <button
              className="icon-button"
              aria-label="Notifications"
              aria-expanded={notificationsOpen}
              onClick={() => {
                setNotificationsOpen((open) => !open);
                setSearchOpen(false);
                setNotifications((current) =>
                  current.map((item) => ({ ...item, unread: false })),
                );
              }}
            >
              <Bell size={16} />
              {unreadCount > 0 && <span className="bell-count">{unreadCount}</span>}
            </button>
            {notificationsOpen && (
              <div className="utility-pop" role="dialog" aria-label="Notifications">
                <h2>Notifications</h2>
                {notifications.length === 0 && (
                  <p className="utility-empty">No notifications yet.</p>
                )}
                {notifications.map((item) => (
                  <div className="utility-note" key={item.id}>
                    <span>{item.text}</span>
                    <small>{new Date(item.at).toLocaleTimeString()}</small>
                  </div>
                ))}
              </div>
            )}
          </div>
          <button
            className="outline-button"
            onClick={() => navigateToPage("Wallet")}
          >
            <Wallet size={15} /> Wallet
          </button>
          {user ? (
            <button className="avatar" aria-label="Sign out" onClick={logout}>
              <LogOut size={14} />
            </button>
          ) : (
            <button
              className="outline-button sign-in-button"
              aria-label="Sign in"
              onClick={() => openSignIn(activePage === "Wallet" ? "Wallet" : "Trade")}
            >
              Sign in
            </button>
          )}
        </div>
      </header>

      {activePage !== "Home" && (
        <section className="ticker-strip" aria-label="Active database markets">
          {markets.map((market) => (
            <button
              className="ticker-item"
              key={market.marketId}
              onClick={() => selectMarket(market.marketId)}
            >
              <Star size={13} />
              <span>{market.symbol}</span>
              <strong title="Binance reference price">
                {referencePrices[referenceSymbol(market.symbol)]
                  ? compactAmount(referencePrices[referenceSymbol(market.symbol)])
                  : market.lastPrice
                    ? compactAmount(market.lastPrice)
                    : "—"}
              </strong>
            </button>
          ))}
          {markets.length === 0 && marketsStatus === "loading" && (
            <div className="market-skeletons" role="status" aria-label="Loading markets">
              <span className="market-skeleton" />
              <span className="market-skeleton" />
              <span className="market-skeleton" />
            </div>
          )}
        </section>
      )}

      {pageError && activePage !== "Home" && (
        <p className="order-notice" role="alert">
          {pageError}
        </p>
      )}

      {activePage !== "Trade" ? (
        <>
          {renderPage()}
          <footer className="statusbar">
            <span><i className="status-dot" /> Database-backed spot</span>
            <span>WebSocket <b>{connection}</b></span>
            <span>{user ? `Signed in · ${user.username}` : "Not signed in"}</span>
            <span className="footer-spacer" />
            <span>VAULTLINE</span>
          </footer>
        </>
      ) : (
        <>
          <div className="terminal-grid">
            <section className="panel chart-panel">
              <div className="panel-header pair-header">
                <div className="pair-name">
                  <span className="coin-icon">
                    {chartBaseAsset.slice(0, 1) ?? "—"}
                  </span>
                  <div>
                    <h1>{chartSymbol}</h1>
                    <p>
                      {isTradableMarket
                        ? "VAULTLINE trading enabled"
                        : "Waiting for an active VAULTLINE market"}
                    </p>
                  </div>
                </div>
                <div className="pair-stats">
                  <div>
                    <span>Reference price</span>
                    <strong>
                      {externalPrice
                        ? compactAmount(externalPrice)
                        : referencePrices[referenceSymbol(chartSymbol)]
                          ? compactAmount(referencePrices[referenceSymbol(chartSymbol)])
                          : "—"}
                    </strong>
                  </div>
                  <div>
                    <span>VAULTLINE last execution</span>
                    <strong>
                      {isTradableMarket && selectedMarket?.lastPrice
                        ? compactAmount(selectedMarket.lastPrice)
                        : "—"}
                    </strong>
                  </div>
                </div>
                <button className="icon-button" aria-label="Chart settings">
                  <Settings size={16} />
                </button>
              </div>
              <div
                className="chart-market-switcher"
                role="group"
                aria-label="Chart market"
              >
                {markets.map((market) => (
                    <button
                      type="button"
                      key={market.marketId}
                      className={chartSymbol === market.symbol ? "selected" : ""}
                      aria-pressed={chartSymbol === market.symbol}
                      onClick={() => selectChartMarket(market.symbol)}
                    >
                      <span>{market.symbol}</span>
                      <small>VAULTLINE spot</small>
                    </button>
                ))}
              </div>
              <div className="toolbar">
                <div className="tool-group">
                  <span>Reference chart · 1m</span>
                  <span className="divider" />
                  <span>VAULTLINE executions: {marketTrades.length}</span>
                </div>
                <div className="tool-group">
                  <button
                    className="icon-button"
                    aria-label="Refresh market data"
                    onClick={refreshAccount}
                  >
                    <SlidersHorizontal size={15} />
                  </button>
                </div>
              </div>
              <div className="chart-area">
                <Chart
                  symbol={chartSymbol}
                  trades={marketTrades}
                  onExternalPrice={setExternalPrice}
                />
              </div>
            </section>
            <aside className="panel book-panel">
              <div className="panel-header">
                <div>
                  <h2>VAULTLINE order book</h2>
                  <p className="muted">Every resting order · {chartSymbol}</p>
                </div>
                <span className={`status-dot ${connection === "connected" ? "" : "offline"}`} />
              </div>
              <div className="book-head">
                <span>Price ({chartQuoteAsset})</span>
                <span>Size ({chartBaseAsset})</span>
                <span>User</span>
              </div>
              <div className="book-rows asks" ref={askListRef}>
                {isTradableMarket && bookAsks.map((level) => (
                  <button
                    className="book-row ask"
                    key={`ask-${level.orderId ?? level.price}`}
                    onClick={() => fillFromBook(level.price)}
                    aria-label={`Set limit price to ${level.price}`}
                  >
                    <span>{compactAmount(level.price)}</span>
                    <span>{compactAmount(level.totalQty)}</span>
                    <span className="user-code">{level.userId || "--------"}</span>
                  </button>
                ))}
                {isTradableMarket && bookAsks.length === 0 && (
                  <p className="empty">
                    No resting asks. Open sell orders appear here; completed trades are listed below.
                  </p>
                )}
                {!isTradableMarket && (
                  <p className="empty">{bookUnavailableMessage}</p>
                )}
              </div>
              <div className="spread">
                <span>Spread</span>
                <strong>{spread === null ? "—" : compactAmount(String(spread))}</strong>
                <span>{chartQuoteAsset}</span>
              </div>
              <div className="book-rows">
                {isTradableMarket && bookBids.map((level) => (
                  <button
                    className="book-row bid"
                    key={`bid-${level.orderId ?? level.price}`}
                    onClick={() => fillFromBook(level.price)}
                    aria-label={`Set limit price to ${level.price}`}
                  >
                    <span>{compactAmount(level.price)}</span>
                    <span>{compactAmount(level.totalQty)}</span>
                    <span className="user-code">{level.userId || "--------"}</span>
                  </button>
                ))}
                {isTradableMarket && bookBids.length === 0 && (
                  <p className="empty">
                    No resting bids. Open buy orders appear here; completed trades are listed below.
                  </p>
                )}
              </div>
              <h3 className="book-section-title">Completed trades</h3>
              <div className="recent-header">
                <span>Price</span>
                <span>Size</span>
                <span>Buyer / seller</span>
              </div>
              <div className="recent-trades">
                {marketTrades.map((trade, index) => (
                  <div key={`${trade.executed_at}-${index}`}>
                    <span>{compactAmount(trade.price)}</span>
                    <span>{compactAmount(trade.quantity)}</span>
                    <span>
                      {trade.buyerId || "--------"} / {trade.sellerId || "--------"}
                    </span>
                  </div>
                ))}
                {marketTrades.length === 0 && (
                  <p className="empty">
                    No completed trades on this market yet. Executions from every account stay here.
                  </p>
                )}
              </div>
            </aside>
            <section className="panel order-panel">
              <div className="panel-header">
                <div>
                  <h2>Place {orderType.toLowerCase()} order</h2>
                  <p className="muted">
                    Available · {compactAmount(availableBalance)}{" "}
                    {side === "BUY"
                      ? chartQuoteAsset
                      : chartBaseAsset}
                  </p>
                </div>
                <button className="icon-button" aria-label="Order help">
                  <CircleHelp size={15} />
                </button>
              </div>
              <div className="order-tabs">
                <button
                  type="button"
                  className={side === "BUY" ? "active buy" : ""}
                  onClick={() => {
                    if (side !== "BUY") resetField("amount");
                    setSide("BUY");
                  }}
                >
                  Buy
                </button>
                <button
                  type="button"
                  className={side === "SELL" ? "active sell" : ""}
                  onClick={() => {
                    if (side !== "SELL") resetField("amount");
                    setSide("SELL");
                  }}
                >
                  Sell
                </button>
              </div>
              <div className="form-tabs">
                <button
                  type="button"
                  className={orderType === "LIMIT" ? "active" : ""}
                  onClick={() => {
                    if (orderType !== "LIMIT") resetField("amount");
                    setOrderType("LIMIT");
                  }}
                >
                  Limit
                </button>
                <button
                  type="button"
                  className={orderType === "MARKET" ? "active" : ""}
                  onClick={() => {
                    if (orderType !== "MARKET") resetField("amount");
                    setOrderType("MARKET");
                  }}
                >
                  Market
                </button>
                <button type="button" disabled title="Stop orders are not enabled yet">
                  Stop limit
                </button>
              </div>
              <form onSubmit={submitOrder}>
                {orderType === "LIMIT" && (
                  <label>
                    Price <span>{chartQuoteAsset}</span>
                    <input
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder={
                        externalPrice
                          ? `Reference ${compactAmount(externalPrice)}`
                          : "Your price"
                      }
                      {...register("price")}
                      disabled={!isTradableMarket}
                      aria-invalid={Boolean(errors.price)}
                    />
                    {errors.price && (
                      <small className="field-error">{errors.price.message}</small>
                    )}
                  </label>
                )}
                <label>
                  {orderType === "MARKET" && side === "BUY"
                    ? "Spend amount"
                    : "Amount"}{" "}
                  <span>
                    {orderType === "MARKET" && side === "BUY"
                      ? chartQuoteAsset
                      : chartBaseAsset}
                  </span>
                  <input
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="0"
                    {...register("amount")}
                    disabled={!isTradableMarket}
                    aria-invalid={Boolean(errors.amount)}
                  />
                  {errors.amount && (
                    <small className="field-error">{errors.amount.message}</small>
                  )}
                </label>
                <div className="range-row">
                  <span>Available</span>
                  <strong>
                    {compactAmount(availableBalance)}{" "}
                    {side === "BUY"
                      ? chartQuoteAsset
                      : chartBaseAsset}
                  </strong>
                </div>
                <input
                  className="range"
                  type="range"
                  min="0"
                  max="100"
                  value={percentage}
                  disabled={!isTradableMarket}
                  onChange={(event) =>
                    setOrderPercentage(Number(event.target.value))
                  }
                />
                <div className="range-labels">
                  <span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>100%</span>
                </div>
                <div className="order-summary">
                  <span>
                    {orderType === "MARKET"
                      ? side === "BUY"
                        ? "Maximum spend"
                        : "Execution"
                      : "Estimated total"}
                  </span>
                  <strong>
                    {orderType === "MARKET" && side === "SELL"
                      ? "Best available bids"
                      : orderType === "MARKET" && side === "BUY"
                        ? `${compactAmount(amount)} ${chartQuoteAsset}`
                        : Number.isFinite(numericTotal) && numericTotal > 0
                        ? `${numericTotal.toLocaleString("en-US")} ${chartQuoteAsset}`
                        : `— ${chartQuoteAsset}`}
                  </strong>
                </div>
                {user && (
                  <label>
                    Re-enter password
                    <input
                      type="password"
                      autoComplete="current-password"
                      value={accountPassword}
                      onChange={(event) => setAccountPassword(event.target.value)}
                      disabled={!isTradableMarket}
                    />
                  </label>
                )}
                <button
                  className={`cta ${side === "SELL" ? "sell-cta" : ""}`}
                  type="submit"
                  disabled={loading || !isTradableMarket || !user}
                >
                  {loading
                    ? "Submitting…"
                    : !isTradableMarket
                      ? marketsStatus === "loading"
                        ? "Loading market"
                        : marketsStatus === "error"
                          ? "Market data unavailable"
                          : "Market unavailable"
                      : !user
                        ? "Sign in to trade"
                        : `Place ${side.toLowerCase()} ${orderType.toLowerCase()} order`}
                </button>
              </form>
              {notice && <p className="order-notice" role="status">{notice}</p>}
              <p className="secure-note">
                <Command size={13} />
                {!isTradableMarket
                  ? tradingUnavailableMessage
                  : orderType === "MARKET"
                  ? "Fills only against resting orders from other accounts. Any size nobody is offering is canceled."
                  : "Rests on the book until another account crosses it. A buy needs a sell at or below your price. A sell needs a buy at or above your price."}
              </p>
            </section>
            <section className="panel history-panel">
              <div className="history-tabs">
                {(
                  ["Open orders", "Order history", "Trade history", "Assets"] as const
                ).map((tab) => (
                  <button
                    key={tab}
                    className={historyTab === tab ? "active" : ""}
                    onClick={() => setHistoryTab(tab)}
                  >
                    {tab}
                    {tab === "Open orders" && (
                      <span>{openOrdersForMarket.length}</span>
                    )}
                  </button>
                ))}
              </div>
              {renderHistory()}
            </section>
          </div>
          <footer className="statusbar">
            <span><i className={`status-dot ${pageError ? "offline" : ""}`} /> {pageError ? "API unavailable" : "Spot API ready"}</span>
            <span>WebSocket <b>{connection}</b></span>
            <span>{user ? `Account · ${user.username}${user.publicId ? ` · ${user.publicId}` : ""}` : "Sign in to place orders"}</span>
            <span className="footer-spacer" />
            <span>Internal book and trades</span>
            <span>VAULTLINE</span>
          </footer>
        </>
      )}
    </main>
    </>
  );
}
