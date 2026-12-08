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
  ColorType,
  LineSeries,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type Time,
} from "lightweight-charts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { BRAND } from "../config/brand";
import {
  apiRequest,
  invalidateApiBaseUrl,
  resolveWebSocketUrl,
} from "../src/lib/api";
import { BINANCE_ENDPOINTS } from "../src/features/market-feed/config/endpoints";
import {
  AuthPage,
  CHART_MARKETS,
  EarnPage,
  FuturesPage,
  HomePage,
  MarketsPage,
  P2PPage,
  TRADABLE_MARKETS,
  WalletPage,
  type ApiBalance,
  type ApiMarket,
  type CurrentUser,
} from "./ProductPages";
import { MarketFeedPanel } from "../src/features/market-feed";

type PageName =
  | "Home"
  | "Markets"
  | "Trade"
  | "Futures"
  | "P2P"
  | "Earn"
  | "Wallet"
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

type DepthLevel = { price: string; totalQty: string };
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
};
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
type ChartPoint = { time: number; value: number };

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

function formatPricePrecision(value: string, precision: number): string {
  const [whole, fraction = ""] = value.split(".");
  if (precision === 0) return whole;
  return `${whole}.${fraction.slice(0, precision).padEnd(precision, "0")}`;
}

function mergeChartPoints(
  existing: ChartPoint[],
  incoming: ChartPoint[],
): ChartPoint[] {
  const points = new Map(existing.map((point) => [point.time, point]));
  for (const point of incoming) points.set(point.time, point);
  return [...points.values()].sort((a, b) => a.time - b.time).slice(-300);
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
  const seriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const executionSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const fittedSymbolRef = useRef("");
  const [externalPoints, setExternalPoints] = useState<ChartPoint[]>([]);
  const [sourceStatus, setSourceStatus] = useState("connecting");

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
    const series = chart.addSeries(LineSeries, {
      color: "#238263",
      lineWidth: 2,
      priceLineVisible: false,
    });
    const executionSeries = chart.addSeries(LineSeries, {
      color: "#f0ad3e",
      lineVisible: true,
      pointMarkersVisible: true,
      lineWidth: 1,
      pointMarkersRadius: 5,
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
    let active = true;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let retries = 0;
    let hostIndex = 0;
    let streamLive = false;
    const controller = new AbortController();
    const normalizedSymbol = symbol.toLowerCase();

    setExternalPoints([]);
    setSourceStatus("connecting");
    onExternalPrice(null);

    const loadHistory = async () => {
      for (const host of BINANCE_ENDPOINTS.rest) {
        try {
          const response = await fetch(
            `${host}/api/v3/klines?symbol=${symbol}&interval=1m&limit=500`,
            { signal: controller.signal, cache: "no-store" },
          );
          if (!response.ok) continue;
          const rows = (await response.json()) as unknown[][];
          const points = rows.flatMap((row) => {
            if (!Array.isArray(row) || row.length <= 4) return [];
            const time = Math.floor(Number(row[0]) / 1000);
            const value = Number(row[4]);
            return Number.isFinite(time) && Number.isFinite(value)
              ? [{ time, value }]
              : [];
          });
          if (points.length > 0 && active) {
            setExternalPoints((current) => mergeChartPoints(points, current));
            onExternalPrice(String(points[points.length - 1].value));
            return;
          }
        } catch {
          if (controller.signal.aborted) return;
        }
      }
      if (active && !streamLive) {
        setSourceStatus("waiting for live candles");
      }
    };

    const scheduleReconnect = () => {
      if (!active || reconnectTimer) return;
      streamLive = false;
      hostIndex = (hostIndex + 1) % BINANCE_ENDPOINTS.websocket.length;
      setSourceStatus("reconnecting");
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, Math.min(15000, 1000 * 2 ** retries++));
    };

    const connect = () => {
      if (!active) return;
      try {
        const connectedSocket = new WebSocket(
          `${BINANCE_ENDPOINTS.websocket[hostIndex]}/ws/${normalizedSymbol}@kline_1m`,
        );
        socket = connectedSocket;
        connectedSocket.onopen = () => {
          streamLive = true;
          retries = 0;
          setSourceStatus("live");
        };
        connectedSocket.onmessage = (message) => {
          try {
            const event = JSON.parse(String(message.data)) as {
              e?: string;
              k?: { t?: number; c?: string };
            };
            const time = Math.floor(Number(event.k?.t) / 1000);
            const value = Number(event.k?.c);
            if (event.e !== "kline" || !Number.isFinite(time) || !Number.isFinite(value)) {
              return;
            }
            const point = { time, value };
            streamLive = true;
            setExternalPoints((current) => mergeChartPoints(current, [point]));
            onExternalPrice(String(event.k?.c));
            setSourceStatus("live");
          } catch (error) {
            console.error("Invalid Binance candle message:", error);
          }
        };
        connectedSocket.onerror = () => connectedSocket.close();
        connectedSocket.onclose = scheduleReconnect;
      } catch {
        scheduleReconnect();
      }
    };

    void loadHistory();
    connect();
    return () => {
      active = false;
      controller.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [symbol, onExternalPrice]);

  useEffect(() => {
    if (!seriesRef.current || !chartRef.current) return;
    seriesRef.current.setData(
      externalPoints.map((point) => ({
        time: point.time as Time,
        value: point.value,
      })),
    );
    if (externalPoints.length > 0 && fittedSymbolRef.current !== symbol) {
      chartRef.current.timeScale().fitContent();
      fittedSymbolRef.current = symbol;
    }
  }, [externalPoints, symbol]);

  useEffect(() => {
    if (!executionSeriesRef.current) return;
    const pointsBySecond = new Map<number, { time: Time; value: number }>();
    const earliestChartTime = externalPoints[0]?.time ?? -Infinity;
    const latestChartTime =
      externalPoints[externalPoints.length - 1]?.time ?? Infinity;
    for (const trade of [...trades].sort(
      (a, b) =>
        new Date(a.executed_at).getTime() - new Date(b.executed_at).getTime(),
    )) {
      const timestamp = Math.floor(new Date(trade.executed_at).getTime() / 1000);
      const value = Number(trade.price);
      if (
        Number.isFinite(timestamp) &&
        Number.isFinite(value) &&
        timestamp >= earliestChartTime &&
        timestamp <= latestChartTime
      ) {
        pointsBySecond.set(timestamp, {
          time: timestamp as Time,
          value,
        });
      }
    }
    executionSeriesRef.current.setData([...pointsBySecond.values()]);
    if (pointsBySecond.size > 0) chartRef.current?.timeScale().fitContent();
  }, [externalPoints, symbol, trades]);

  return (
    <>
      <div
        ref={containerRef}
        className="real-chart"
        aria-label={`${symbol} live Binance price chart`}
      />
      <div className="chart-mode-note">
        Binance 1m · External Reference · {sourceStatus}
      </div>
      <div className="chart-trade-legend">
        <i /> VAULTLINE execution markers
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
  const [historyTab, setHistoryTab] = useState<HistoryTab>("Open orders");
  const [connection, setConnection] = useState("connecting");
  const [refreshVersion, setRefreshVersion] = useState(0);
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
    formState: { errors, dirtyFields },
  } = useForm<OrderValues>({
    resolver: zodResolver(orderSchema),
    defaultValues: { price: "", amount: "" },
  });

  const selectedMarket = markets.find(
    (market) => String(market.marketId) === selectedMarketId,
  );
  const selectedChartMarket = CHART_MARKETS.find(
    (market) => market.symbol === chartSymbol,
  );
  const chartBaseAsset = chartSymbol.split("/")[0];
  const chartQuoteAsset = chartSymbol.split("/")[1];
  const isTradableMarket = Boolean(
    selectedMarket &&
      selectedMarket.symbol === chartSymbol &&
      TRADABLE_MARKETS.has(chartSymbol),
  );
  const tradingUnavailableMessage =
    marketsStatus === "loading"
      ? "Loading active VAULTLINE markets. Trading is temporarily unavailable."
      : marketsStatus === "error"
        ? "VAULTLINE market data is unavailable. Check the API connection."
        : TRADABLE_MARKETS.has(chartSymbol)
          ? `${chartSymbol} requires an active VAULTLINE market before trading.`
          : `${chartSymbol} is not supported for VAULTLINE trading.`;
  const bookUnavailableMessage =
    marketsStatus === "loading"
      ? "Waiting for market data."
      : marketsStatus === "error"
        ? "VAULTLINE markets could not be loaded. Check the API connection."
        : TRADABLE_MARKETS.has(chartSymbol)
          ? selectedMarket
            ? `No resting orders are currently available for ${chartSymbol}.`
            : `No active VAULTLINE market is configured for ${chartSymbol}.`
          : `${chartSymbol} is not supported by the VAULTLINE order book.`;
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
  const openOrdersForMarket = openOrders.filter(
    (order) => String(order.market_id) === selectedMarketId,
  );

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
          (market) =>
            market.symbol === desiredSymbol &&
            TRADABLE_MARKETS.has(market.symbol),
        );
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
  }, [selectedMarketId, refreshVersion]);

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
  }, [user, refreshVersion]);

  useEffect(() => {
    if (!selectedMarket || dirtyFields.price) return;
    const referencePrice = externalPrice ?? selectedMarket.lastPrice;
    if (referencePrice) {
      setValue(
        "price",
        formatPricePrecision(referencePrice, selectedMarket.pricePrecision),
      );
    }
  }, [
    dirtyFields.price,
    externalPrice,
    selectedMarket?.lastPrice,
    selectedMarket?.marketId,
    selectedMarket?.pricePrecision,
    setValue,
  ]);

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
                setOrderBook(event.data);
              }
              if (
                (event.type === "TRADE_EXECUTED" ||
                  event.type === "ORDER_CANCELLED" ||
                  event.type === "MARKET_ORDER_COMPLETED") &&
                eventMarketId === selectedMarketId
              ) {
                setRefreshVersion((version) => version + 1);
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
        );
        setNotice("External Reference price copied into the limit price.");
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
        body: JSON.stringify(payload),
      });
      setNotice(`${result.message} · Order ${result.orderId}`);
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
    try {
      await apiRequest("/api/auth/logout", { method: "POST" });
      setUser(null);
      setActivePage("Home");
      setNotice("Signed out.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to sign out");
    }
  };

  const fillFromBook = (bookPrice: string) => {
    setValue(
      "price",
      formatPricePrecision(bookPrice, selectedMarket?.pricePrecision ?? 2),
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
    const activeMarket = TRADABLE_MARKETS.has(symbol)
      ? markets.find((market) => market.symbol === symbol)
      : undefined;
    setSelectedMarketId(
      activeMarket ? String(activeMarket.marketId) : "",
    );
    setNotice(
      TRADABLE_MARKETS.has(symbol) && activeMarket
        ? ""
        : TRADABLE_MARKETS.has(symbol)
          ? `${symbol} requires an active VAULTLINE market before trading.`
          : `${symbol} is not supported for VAULTLINE trading.`,
    );
  };

  const selectMarket = (marketId: number) => {
    const market = markets.find((item) => item.marketId === marketId);
    if (!market) return;
    if (!CHART_MARKETS.some((item) => item.symbol === market.symbol)) {
      setNotice(`${market.symbol} is not supported by this terminal.`);
      return;
    }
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
          <p>Open orders for this market will appear here.</p>
        </div>
      ) : (
        <div className="open-order-list">
          {openOrdersForMarket.map((order) => (
            <div className="open-order" key={order.id}>
              <span className={order.side === "BUY" ? "positive" : "negative"}>
                {order.side}
              </span>
              <span>
                {order.type === "MARKET"
                  ? `${compactAmount(order.filled_qty)} ${selectedMarket?.baseAsset} · Market`
                  : `${compactAmount(order.filled_qty)} / ${compactAmount(order.qty)} ${selectedMarket?.baseAsset} @ ${compactAmount(order.price)} ${selectedMarket?.quoteAsset}`}
              </span>
              <button onClick={() => void cancelOrder(order.id)}>Cancel</button>
            </div>
          ))}
        </div>
      );
    }

    if (historyTab === "Order history") {
      const marketOrders = orderHistory.filter(
        (order) => String(order.market_id) === selectedMarketId,
      );
      return marketOrders.length === 0 ? (
        <div className="empty-state">
          <strong>No order history</strong>
          <p>Completed and cancelled orders will appear here.</p>
        </div>
      ) : (
        <div className="open-order-list">
          {marketOrders.map((order) => (
            <div className="open-order" key={order.id}>
              <span className={order.side === "BUY" ? "positive" : "negative"}>
                {order.side}
              </span>
              <span>
                {order.type === "MARKET"
                  ? `${compactAmount(order.filled_qty)} ${selectedMarket?.baseAsset} · Market${order.side === "BUY" && order.quote_amount ? ` · Budget ${compactAmount(order.quote_amount)} ${selectedMarket?.quoteAsset}` : ""}`
                  : `${compactAmount(order.filled_qty)} / ${compactAmount(order.qty)} ${selectedMarket?.baseAsset} @ ${compactAmount(order.price)} ${selectedMarket?.quoteAsset}`}
              </span>
              <strong>{order.status}</strong>
            </div>
          ))}
        </div>
      );
    }

    if (historyTab === "Trade history") {
      return marketTrades.length === 0 ? (
        <div className="empty-state">
          <strong>No executed trades</strong>
          <p>Internal market executions will appear here.</p>
        </div>
      ) : (
        <div className="recent-trades">
          {marketTrades.map((trade, index) => (
            <div key={`${trade.executed_at}-${index}`}>
              <span>{compactAmount(trade.price)}</span>
              <span>{compactAmount(trade.quantity)}</span>
              <time>{new Date(trade.executed_at).toLocaleTimeString()}</time>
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
    if (activePage === "Futures") return <FuturesPage />;
    if (activePage === "P2P") return <P2PPage />;
    if (activePage === "Earn") return <EarnPage />;
    if (activePage === "Wallet") {
      return (
        <WalletPage
          balances={balances}
          authenticated={Boolean(user)}
          onSignIn={() => openSignIn("Wallet")}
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

  const spread =
    orderBook.bids[0] && orderBook.asks[0]
      ? Number(orderBook.asks[0].price) - Number(orderBook.bids[0].price)
      : null;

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
        </nav>
        <div className="top-actions">
          {activePage !== "Home" && (
            <>
              <button className="icon-button" aria-label="Search">
                <Search size={16} />
              </button>
              <button className="icon-button" aria-label="Notifications">
                <Bell size={16} />
              </button>
            </>
          )}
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
        <div className="demo-banner">
          <span className="status-dot" />
          Spot limit and market orders use VAULTLINE data. Futures, P2P, and Earn are demo UI only.
        </div>
      )}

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
              <strong>
                {market.lastPrice
                  ? `${compactAmount(market.lastPrice)} ${market.quoteAsset}`
                  : "No trades"}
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
            <span>v1 demo</span>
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
                        : "External chart · VAULTLINE trading coming soon"}
                    </p>
                  </div>
                </div>
                <div className="pair-stats">
                  <div>
                    <span>Live External Reference</span>
                    <strong>
                      {externalPrice ? compactAmount(externalPrice) : "—"}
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
                {CHART_MARKETS.map((market) => {
                  const tradable = Boolean(
                    marketsStatus === "ready" &&
                      TRADABLE_MARKETS.has(market.symbol) &&
                      markets.some((item) => item.symbol === market.symbol),
                  );
                  return (
                    <button
                      type="button"
                      key={market.symbol}
                      className={chartSymbol === market.symbol ? "selected" : ""}
                      aria-pressed={chartSymbol === market.symbol}
                      onClick={() => selectChartMarket(market.symbol)}
                    >
                      <span>{market.symbol}</span>
                      <small>
                        {tradable
                          ? "VAULTLINE spot"
                          : marketsStatus === "error"
                            ? "Status unavailable"
                            : "External reference"}
                      </small>
                    </button>
                  );
                })}
              </div>
              <div className="toolbar">
                <div className="tool-group">
                  <span>Live Binance 1m reference chart</span>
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
                  symbol={selectedChartMarket?.binanceSymbol ?? "BTCUSDT"}
                  trades={marketTrades}
                  onExternalPrice={setExternalPrice}
                />
              </div>
            </section>
            <aside className="panel book-panel">
              <div className="panel-header">
                <div>
                  <h2>VAULTLINE order book</h2>
                  <p className="muted">{chartSymbol}</p>
                </div>
                <span className={`status-dot ${connection === "connected" ? "" : "offline"}`} />
              </div>
              <div className="book-head">
                <span>Price ({chartQuoteAsset})</span>
                <span>Size ({chartBaseAsset})</span>
                <span>Total</span>
              </div>
              <div className="book-rows">
                {isTradableMarket && orderBook.asks.slice(0, 8).reverse().map((level) => (
                  <button
                    className="book-row ask"
                    key={`ask-${level.price}`}
                    onClick={() => fillFromBook(level.price)}
                    aria-label={`Set limit price to ${level.price}`}
                  >
                    <span>{compactAmount(level.price)}</span>
                    <span>{compactAmount(level.totalQty)}</span>
                    <span>Use</span>
                  </button>
                ))}
                {isTradableMarket && orderBook.asks.length === 0 && (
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
                {isTradableMarket && orderBook.bids.slice(0, 8).map((level) => (
                  <button
                    className="book-row bid"
                    key={`bid-${level.price}`}
                    onClick={() => fillFromBook(level.price)}
                    aria-label={`Set limit price to ${level.price}`}
                  >
                    <span>{compactAmount(level.price)}</span>
                    <span>{compactAmount(level.totalQty)}</span>
                    <span>Use</span>
                  </button>
                ))}
                {isTradableMarket && orderBook.bids.length === 0 && (
                  <p className="empty">
                    No resting bids. Open buy orders appear here; completed trades are listed below.
                  </p>
                )}
              </div>
              <div className="recent-header">
                <h3>Recent internal trades</h3>
                <span>Price</span>
                <span>Amount</span>
              </div>
              <div className="recent-trades">
                {marketTrades.slice(0, 5).map((trade, index) => (
                  <div key={`${trade.executed_at}-${index}`}>
                    <span>{compactAmount(trade.price)}</span>
                    <span>{compactAmount(trade.quantity)}</span>
                    <time>{new Date(trade.executed_at).toLocaleTimeString()}</time>
                  </div>
                ))}
                {marketTrades.length === 0 && (
                  <p className="empty">No completed trades stored yet.</p>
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
                  ? "Executes against the best available VAULTLINE prices. Any unfilled remainder is canceled."
                  : "Limit orders execute against the VAULTLINE book; chart prices are external reference only."}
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
            <span>{user ? `Account · ${user.username}` : "Sign in to place orders"}</span>
            <span className="footer-spacer" />
            <span>Internal book and trades</span>
            <span>v1 demo</span>
          </footer>
        </>
      )}
    </main>
    {activePage === "Trade" && (
      <MarketFeedPanel pair={selectedChartMarket?.binanceSymbol ?? "BTCUSDT"} />
    )}
    </>
  );
}
