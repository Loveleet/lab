import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import moment from "moment";
import * as XLSX from "xlsx";
import TradeFilterPanel from "./components/TradeFilterPanel";
import DashboardCard from './components/DashboardCard';  // adjust path if needed
import TableView from "./components/TableView";
import Sidebar from "./components/Sidebar";
import ChartGrid from "./components/ChartGrid";
import { Routes, Route } from "react-router-dom";
import ChartGridPage from "./components/ChartGridPage";
import CustomChartGrid from "./components/CustomChartGrid";
import PairStatsGrid from "./components/PairStatsGrid";
// import SettingsPage from './components/SettingsPage';
import ReportDashboard from './components/ReportDashboard';
import BinanceIncomeHistoryPage from './components/BinanceIncomeHistoryPage';
import ListViewPage from './components/ListViewPage';
import LiveTradeViewPage from './components/LiveTradeViewPage';
import LiveRunningTradesPage from './components/LiveRunningTradesPage';
import LoginPage from './components/LoginPage';
import { checkSession, logoutApi, extendSession, AuthContext } from './auth';

import GroupViewPage from './pages/GroupViewPage';
import AnalyticsPage from './analytics/AnalyticsPage';
import AnalyticsChartPage from './analytics/pages/ChartPage';
import RefreshControls from './components/RefreshControls';
import ToolbarSegment from "./components/ToolbarSegment";
import EmaTrendGrid, { EmaUpdatedAgo } from "./components/EmaTrendGrid";
import TradeComparePage from "./components/TradeComparePage";
import ClientsPage from "./components/ClientsPage";
import SoundSettings from "./components/SoundSettings";
import ExchangeBulkActionsPanel from "./components/ExchangeBulkActionsPanel";
import { API_BASE_URL, getApiBaseUrl, api, apiFetch, loadRuntimeApiConfig, isLocalhostOrigin, isGitHubPagesOrigin, getLocalhostUseCloudFallback } from "./config";
import { fetchTradesSmart, flushClosedCache, getClosedCacheStats, mergeRunningAndClosed, isClosedTrade, isRunningTrade } from "./tradesCache";
import {
  isHedgeClosedTrade,
  isDirectClosedTrade,
  getTradePl,
  matchesSingleDayView,
  getTradeCloseMoment,
  resolveActiveViewDay,
  getTradeType,
  isRunningLikeTrade,
  tradeVenue,
  tradeClientId,
  tradeClientName,
  isClosedTradeType,
  applyLivePlFromPositions,
  enrichTradesForExchangeApi,
  isExchangeSyncTrade,
  pythonAccountQuery,
  overlayPositionKey,
} from "./tradeFilterUtils";
import { getRobustSymbolOptional } from "./tradeSymbolUtils";
import ExchangeFilterToggle from "./analytics/components/filters/ExchangeFilterToggle";
import { isDeltaListed, useDeltaFutures } from "./analytics/utils/deltaFutures";

function tradeSignalFrom(trade) {
  return trade?.signalfrom ?? trade?.signalFrom ?? trade?.SignalFrom ?? "";
}

/** CHILD, CHILD1, CHILD2, … → one filter key "CHILD" */
function normalizeSignalFrom(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const upper = s.toUpperCase();
  if (upper === "CHILD" || /^CHILD\d+$/.test(upper)) return "CHILD";
  return s;
}

async function fetchExchangePositionsForTrades(trades) {
  const positions = [];
  try {
    const allRes = await apiFetch("/api/open-positions");
    const allJson = allRes.ok ? await allRes.json().catch(() => ({})) : {};
    const allRows = Array.isArray(allJson.positions) ? allJson.positions : [];
    for (const p of allRows) {
      if (!p || typeof p !== "object") continue;
      positions.push({
        ...p,
        client_id: p.client_id ?? 0,
        exchange: p.exchange || allJson.exchange || "binance",
      });
    }
  } catch (_) {}
  const running = (trades || []).filter(isRunningTrade);
  const seen = new Set();
  const jobs = [];
  for (const t of running) {
    const sym = getRobustSymbolOptional(t.pair || t.symbol);
    if (!sym) continue;
    const key = overlayPositionKey(t, sym);
    if (seen.has(key)) continue;
    seen.add(key);
    jobs.push({
      sym,
      qs: pythonAccountQuery(t),
      cid: tradeClientId(t),
      venue: tradeVenue(t),
    });
  }
  await Promise.all(
    jobs.map(async (job) => {
      try {
        const res = await apiFetch(`/api/open-position?symbol=${encodeURIComponent(job.sym)}${job.qs}`);
        const data = await res.json().catch(() => ({}));
        const rows = Array.isArray(data.positions) ? data.positions : [];
        for (const p of rows) {
          if (!p || typeof p !== "object") continue;
          positions.push({
            ...p,
            client_id: data.client_id ?? job.cid,
            exchange: data.exchange || job.venue,
            symbol: p.symbol || job.sym,
          });
        }
      } catch (_) {}
    })
  );
  return positions;
}

function normalizeExchangePositions(rows, defaults = {}) {
  const out = [];
  for (const p of rows || []) {
    if (!p || typeof p !== "object") continue;
    out.push({
      ...p,
      client_id: p.client_id ?? defaults.client_id ?? 0,
      exchange: p.exchange || defaults.exchange || "binance",
      symbol: p.symbol || defaults.symbol,
    });
  }
  return out;
}

async function tradesWithLiveExchangeOverlay(trades, extraPositions = []) {
  if (!Array.isArray(trades) || !trades.length) return trades;
  const running = trades.filter(isRunningTrade);
  if (!running.length) return trades;

  let enriched = trades;
  const needsClient = running.some(
    (t) => isExchangeSyncTrade(t) && (tradeClientId(t) <= 0 || !String(t.exchange || "").trim())
  );
  if (needsClient) {
    try {
      const res = await apiFetch("/api/clients");
      const data = res.ok ? await res.json().catch(() => ({})) : {};
      enriched = enrichTradesForExchangeApi(trades, data.clients);
    } catch (_) {}
  }

  const fetched = await fetchExchangePositionsForTrades(enriched.filter(isRunningTrade));
  const livePositions = [...normalizeExchangePositions(extraPositions), ...fetched];
  if (!livePositions.length) return enriched;
  return applyLivePlFromPositions(enriched, livePositions);
}

function collapseSignalSelectionMap(previous) {
  const out = {};
  Object.entries(previous || {}).forEach(([key, val]) => {
    const n = normalizeSignalFrom(key);
    if (!n) return;
    if (!Object.prototype.hasOwnProperty.call(out, n)) out[n] = !!val;
    else out[n] = out[n] || !!val;
  });
  return out;
}

function uniqueSortedStrings(values) {
  return Array.from(new Set(values.filter(Boolean).map(String))).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
  );
}

function deriveMachinesFromTrades(trades, toMachineKey) {
  const ids = uniqueSortedStrings(trades.map((t) => toMachineKey(t.machineid)));
  return ids.map((id) => ({ machineid: id, active: true }));
}

function deriveSignalsFromTrades(trades) {
  return uniqueSortedStrings(trades.map((t) => normalizeSignalFrom(tradeSignalFrom(t))));
}

function FlagToggle({ label, on, variant = "buy", onClick, disabled = false, title }) {
  const activeBuy = on && variant === "buy";
  const activeSell = on && variant === "sell";
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      title={title}
      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold uppercase tracking-wide border disabled:opacity-50 ${
        activeBuy
          ? "bg-emerald-500/25 text-emerald-200 border-emerald-400/60"
          : activeSell
          ? "bg-red-500/25 text-red-200 border-red-400/60"
          : "bg-slate-900/60 text-slate-400 border-slate-600/80"
      }`}
    >
      <span
        className={`w-2 h-2 rounded-full ${
          activeBuy ? "bg-emerald-400" : activeSell ? "bg-red-400" : "bg-slate-600"
        }`}
      />
      {on ? `${label} on` : `${label} off`}
    </button>
  );
}

/** Keep prior checkbox state; new keys from trades default to checked. */
function mergeFilterSelections(keys, previous = {}, defaultChecked = true) {
  const out = {};
  keys.forEach((key) => {
    out[key] = Object.prototype.hasOwnProperty.call(previous, key) ? !!previous[key] : defaultChecked;
  });
  return out;
}

// Animated SVG background for LAB title
function AnimatedGraphBackground({ width = 400, height = 80, opacity = 0.4 }) {
  // Two lines: green and red
  const [points1, setPoints1] = useState([]);
  const [points2, setPoints2] = useState([]);
  const tRef = useRef(0);

  // Generate base points
  const basePoints = [0, 40, 80, 120, 160, 200, 240, 280, 320, 360, 400];

  useEffect(() => {
    let frame;
    function animate() {
      tRef.current += 0.008; // Slow animation
      // Animate two lines with sine/cosine and some phase offset
      const p1 = basePoints.map((x, i) => {
        const y = 40 + 20 * Math.sin(tRef.current + i * 0.5) + 10 * Math.sin(tRef.current * 0.5 + i);
        return `${x},${Math.round(y + 20)}`;
      });
      const p2 = basePoints.map((x, i) => {
        const y = 40 + 20 * Math.cos(tRef.current + i * 0.6) + 10 * Math.cos(tRef.current * 0.4 + i);
        return `${x},${Math.round(y)}`;
      });
      setPoints1(p1);
      setPoints2(p2);
      frame = requestAnimationFrame(animate);
    }
    animate();
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <svg
      className="absolute inset-0 w-full h-full pointer-events-none"
      style={{ zIndex: 0, opacity }}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      preserveAspectRatio="none"
    >
      <polyline
        points={points1.join(' ')}
        stroke="green"
        strokeWidth="4"
        fill="none"
        strokeLinejoin="round"
      />
      <polyline
        points={points2.join(' ')}
        stroke="red"
        strokeWidth="4"
        fill="none"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// Helper to display intervals in label
const displayInterval = (interval) =>
  interval === "60"
    ? "1h"
    : interval === "240"
    ? "4h"
    : interval === "D"
    ? "1d"
    : `${interval}m`;

// Helper functions for consistent data parsing
const parseHedge = (hedgeValue) => {
  if (hedgeValue === true || hedgeValue === "true" || hedgeValue === 1 || hedgeValue === "1") return true;
  if (hedgeValue === false || hedgeValue === "false" || hedgeValue === 0 || hedgeValue === "0" || 
      hedgeValue === null || hedgeValue === undefined) return false;
  if (typeof hedgeValue === 'string') {
    const numValue = parseFloat(hedgeValue);
    return !isNaN(numValue) && numValue > 0;
  }
  return false;
};

const parseBoolean = (value) => {
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (typeof value === 'string') {
    const numValue = parseFloat(value);
    return !isNaN(numValue) && numValue > 0;
  }
  return false;
};

const SESSION_CHECK_INTERVAL_MS = 30 * 1000; // check every 30 seconds
const STAY_LOGGED_IN_PROMPT_AFTER_MS = 60 * 60 * 1000; // show "Stay logged in?" after 1 hour
const LOGOUT_TIMER_SECONDS = 15 * 60; // 15 minutes
const LOGOUT_TIMER_STORAGE_KEY = "logout_timer_enabled";

const App = () => {
  const [isLoggedIn, setLoggedIn] = useState(false);
  const [user, setUser] = useState(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [showSessionWarning, setShowSessionWarning] = useState(false);
  const [showStayLoggedInPrompt, setShowStayLoggedInPrompt] = useState(false);
  const [showLogoutPopup, setShowLogoutPopup] = useState(false);
  const [logoutCountdown, setLogoutCountdown] = useState(LOGOUT_TIMER_SECONDS);
  const [logoutTimerEnabled, setLogoutTimerEnabled] = useState(() => {
    try {
      const v = localStorage.getItem(LOGOUT_TIMER_STORAGE_KEY);
      if (v === "false") return false;
      if (v === "true") return true;
    } catch (_) {}
    return true;
  });
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const loggedInAtRef = useRef(0);
  const settingsAppliedOnceRef = useRef(false);
  const sessionMenuRef = useRef(null);

  const [emaTrends, setEmaTrends] = useState(null);
  const [autoExecuteMode, setAutoExecuteMode] = useState(null); // { buyActive, sellActive } or null
  const [manageAutoPosition, setManageAutoPosition] = useState(null); // true | false | null (loading)
  /** Buy/Sell scope for manage auto position — maps to DB manage_auto_position.side (BUY|SELL|BOTH) */
  const [manageAutoPositionSides, setManageAutoPositionSides] = useState(null); // { buyActive, sellActive } | null
  /** Batch set stop from Binance: preview → confirm → password → one request per pair */
  const [setAllStopFlow, setSetAllStopFlow] = useState(null);
  const SET_ALL_STOP_SEC_PER_PAIR = 7;
  const HA_STOP_INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "1d"];

  const [metrics, setMetrics] = useState(null);
  const [selectedBox, setSelectedBox] = useState(null);
  const [tradeData, setTradeData] = useState([]);
  const [binanceRefreshNonce, setBinanceRefreshNonce] = useState(0);
  const [binanceRefreshing, setBinanceRefreshing] = useState(false);
  const [exchangeSyncNotice, setExchangeSyncNotice] = useState("");
  const [clearOrphanOrdersBusy, setClearOrphanOrdersBusy] = useState(false);
  const [closedCacheProgress, setClosedCacheProgress] = useState(null);
  const [closedCacheStats, setClosedCacheStats] = useState(null);
  const forceFullClosedRef = useRef(false);
  const closedTradesRef = useRef([]);
  const closedMetaRef = useRef(null);
  const [toolbarPasswordPrompt, setToolbarPasswordPrompt] = useState(null);
  const [toolbarPassword, setToolbarPassword] = useState("");
  const [toolbarPasswordError, setToolbarPasswordError] = useState("");
  const [toolbarPasswordSubmitting, setToolbarPasswordSubmitting] = useState(false);
  const [demoDataHint, setDemoDataHint] = useState(null); // when API returns _meta.demoData, show hint instead of demo rows
  const [seedLoading, setSeedLoading] = useState(false);
  const [seedError, setSeedError] = useState(null);
  const [apiBaseForBanner, setApiBaseForBanner] = useState(() => (typeof getApiBaseUrl === "function" ? getApiBaseUrl() : ""));
  const [apiUnreachable, setApiUnreachable] = useState(false);
  const [corsError, setCorsError] = useState(false);
  const [localServerDown, setLocalServerDown] = useState(false);
  const [clientData, setClientData] = useState([]);
  const [logData, setLogData] = useState([]);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [machines, setMachines] = useState([]);
  const [signalRadioMode, setSignalRadioMode] = useState(false);
  const [machineRadioMode, setMachineRadioMode] = useState(() => {
    const saved = localStorage.getItem("machineRadioMode");
    return saved ? JSON.parse(saved) : false;
  });
  const toMachineKey = useCallback((id) => (id === null || id === undefined ? "" : String(id)), []);
  const [includeMinClose, setIncludeMinClose] = useState(true);
  const [activeSubReport, setActiveSubReport] = useState("running");
  const [fontSizeLevel, setFontSizeLevel] = useState(() => {
    const saved = localStorage.getItem("fontSizeLevel");
    return saved ? parseInt(saved, 10) : 3; // default level 3
  });
  // Chart settings state
  const [chartSettings, setChartSettings] = useState(() => {
    // Try to load from localStorage for persistence if desired
    const saved = localStorage.getItem("chartSettings");
    return saved
      ? JSON.parse(saved)
      : {
          layout: 3,
          showRSI: true,
          showVolume: true,
        };
  });
  // Persist chartSettings to localStorage on change
  useEffect(() => {
    localStorage.setItem("chartSettings", JSON.stringify(chartSettings));
  }, [chartSettings]);

  // Responsive font scaling: update --app-font-scale on fontSizeLevel change
  useEffect(() => {
    const root = document.documentElement;
    const baseSize = 1; // default rem (1x)
    const adjustment = (fontSizeLevel - 8) * 0.25; // increase/decrease per level
    root.style.setProperty("--app-font-scale", `${baseSize + adjustment}`);
  }, [fontSizeLevel]);

  useEffect(() => {
    localStorage.setItem("fontSizeLevel", fontSizeLevel);
  }, [fontSizeLevel]);

  // Check session on mount (with timeout so we never stay stuck on "Checking session..." if API is slow/missing)
  const SESSION_CHECK_TIMEOUT_MS = 10000;
  useEffect(() => {
    let cancelled = false;
    const timeoutId = setTimeout(() => {
      if (cancelled) return;
      setAuthChecking(false);
      setLoggedIn(false);
      setUser(null);
    }, SESSION_CHECK_TIMEOUT_MS);
    checkSession()
      .then((data) => {
        if (cancelled) return;
        setLoggedIn(!!data);
        if (data) loggedInAtRef.current = Date.now();
        setUser(data?.user ?? null);
        setAuthChecking(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoggedIn(false);
        setUser(null);
        setAuthChecking(false);
      })
      .finally(() => {
        clearTimeout(timeoutId);
      });
    return () => { cancelled = true; clearTimeout(timeoutId); };
  }, []);

  // When user logs in (e.g. from LoginPage), set timer for "Stay logged in?" prompt
  useEffect(() => {
    if (isLoggedIn && loggedInAtRef.current === 0) loggedInAtRef.current = Date.now();
  }, [isLoggedIn]);

  // Periodically verify session and show "Stay logged in?" after 1 hour
  useEffect(() => {
    if (!isLoggedIn) return;
    const id = setInterval(() => {
      checkSession().then((data) => {
        if (!data) {
          setLoggedIn(false);
          setUser(null);
          setShowSessionWarning(false);
          setShowStayLoggedInPrompt(false);
          return;
        }
        setUser(data.user ?? null);
        const elapsed = Date.now() - loggedInAtRef.current;
        if (elapsed >= STAY_LOGGED_IN_PROMPT_AFTER_MS) {
          setShowStayLoggedInPrompt(true);
        }
      });
    }, SESSION_CHECK_INTERVAL_MS);
    return () => clearInterval(id);
  }, [isLoggedIn]);

  // Global 401: any API call that returns 401 (e.g. session expired) → log out
  useEffect(() => {
    const onUnauthorized = () => {
      setLoggedIn(false);
      setShowSessionWarning(false);
    };
    window.addEventListener("lab-unauthorized", onUnauthorized);
    return () => window.removeEventListener("lab-unauthorized", onUnauthorized);
  }, []);

  // -------- Sound / New-Trade settings (non-invasive to filters) --------
  const SOUND_STORAGE_KEY = "soundSettings";
  const [isSoundOpen, setIsSoundOpen] = useState(false);
  const [soundSettings, setSoundSettings] = useState(() => {
    try {
      const saved = localStorage.getItem(SOUND_STORAGE_KEY);
      const merged = (raw) => ({
        browserNotify: false,
        ...(typeof raw === "object" && raw ? raw : {}),
        visualNotify: raw?.visualNotify !== false,
      });
      return saved
        ? merged(JSON.parse(saved))
        : {
            enabled: false,
            volume: 0.7,
            mode: "tts",
            announceActions: { BUY: true, SELL: true },
            announceSignals: {},
            audioUrls: { BUY: "", SELL: "" },
            newTradeWindowHours: 4,
            visualNotify: true,
            browserNotify: false,
          };
    } catch {
      return {
        enabled: false,
        volume: 0.7,
        mode: "tts",
        announceActions: { BUY: true, SELL: true },
        announceSignals: {},
        audioUrls: { BUY: "", SELL: "" },
        newTradeWindowHours: 4,
        visualNotify: true,
        browserNotify: false,
      };
    }
  });
  const [newTradeToasts, setNewTradeToasts] = useState([]);
  const newTradeToastIdRef = useRef(0);
  useEffect(() => {
    localStorage.setItem(SOUND_STORAGE_KEY, JSON.stringify(soundSettings));
  }, [soundSettings]);


  const [layoutOption, setLayoutOption] = useState(() => {
    try {
      const saved = localStorage.getItem("layoutOption");
      if (saved == null || saved === "") return 3;
      const n = parseInt(saved, 10);
      return (Number.isInteger(n) && n >= 1 && n <= 14) ? n : 3;
    } catch (_) {
      return 3;
    }
  }); // default 3 columns per row
  const [signalToggleAll, setSignalToggleAll] = useState(() => {
    const saved = localStorage.getItem("selectedSignals");
    if (saved) {
      const parsed = JSON.parse(saved);
      const allSelected = Object.values(parsed).every((val) => val === true);
      return allSelected ? false : true; // If all selected, button should show ❌ Uncheck
    }
    return true; // Default
  });
  const [machineToggleAll, setMachineToggleAll] = useState(() => {
    const saved = localStorage.getItem("machineToggleAll");
    return saved ? JSON.parse(saved) : true;
  });

  useEffect(() => {
    localStorage.setItem("machineRadioMode", machineRadioMode);
  }, [machineRadioMode]);

  useEffect(() => {
    localStorage.setItem("machineToggleAll", machineToggleAll);
  }, [machineToggleAll]);
  
  // ChartGrid state
  const [showChartGrid, setShowChartGrid] = useState(false);
  const [chartGridSymbols, setChartGridSymbols] = useState(['BTCUSDT', 'ETHUSDT', 'ADAUSDT', 'DOTUSDT']);
  
const [fromDate, setFromDate] = useState(() => {
  const saved = localStorage.getItem("fromDate");
  return saved ? moment(saved) : null;
});

const [toDate, setToDate] = useState(() => {
  const saved = localStorage.getItem("toDate");
  return saved ? moment(saved) : null;
});

const [viewDay, setViewDay] = useState(() => {
  const saved = localStorage.getItem("viewDay");
  return saved ? moment(saved).startOf("day") : null;
});

const [dayViewActive, setDayViewActive] = useState(() => {
  return localStorage.getItem("dayViewActive") === "true" && !!localStorage.getItem("viewDay");
});

useEffect(() => {
  if (viewDay) {
    localStorage.setItem("viewDay", viewDay.format("YYYY-MM-DD"));
  } else {
    localStorage.removeItem("viewDay");
  }
}, [viewDay]);

useEffect(() => {
  if (dayViewActive) {
    localStorage.setItem("dayViewActive", "true");
  } else {
    localStorage.removeItem("dayViewActive");
  }
}, [dayViewActive]);

useEffect(() => {
  if (fromDate) {
    localStorage.setItem("fromDate", fromDate.toISOString());
  } else {
    localStorage.removeItem("fromDate");
  }
}, [fromDate]);

useEffect(() => {
  if (toDate) {
    localStorage.setItem("toDate", toDate.toISOString());
  } else {
    localStorage.removeItem("toDate");
  }
}, [toDate]);

  const [selectedSignals, setSelectedSignals] = useState(() => {
    try {
      const saved = localStorage.getItem("selectedSignals");
      if (saved) return collapseSignalSelectionMap(JSON.parse(saved));
    } catch (_) {}
    return {};
  });
  const [intervalRadioMode, setIntervalRadioMode] = useState(false);
  const [actionRadioMode, setActionRadioMode] = useState(false);

const [selectedActions, setSelectedActions] = useState({
  BUY: true,
  SELL: true,
});
const [liveFilter, setLiveFilter] = useState(() => {
  const saved = localStorage.getItem("liveFilter");
  if (saved) {
    try {
      return JSON.parse(saved);
    } catch {
      return { true: true, false: true };
    }
  }
  return { true: true, false: true }; // Both checked by default (show all)
});
const [selectedExchanges, setSelectedExchanges] = useState(() => {
  try {
    const saved = localStorage.getItem("selectedExchanges");
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && (parsed.binance || parsed.delta)) {
        return { binance: !!parsed.binance, delta: !!parsed.delta };
      }
    }
  } catch (_) {}
  return { binance: true, delta: true };
});
useEffect(() => {
  localStorage.setItem("selectedExchanges", JSON.stringify(selectedExchanges));
}, [selectedExchanges]);
const [pairExchangeMode, setPairExchangeMode] = useState(() => {
  try {
    const saved = localStorage.getItem("dashboardPairExchangeMode");
    if (saved === "both" || saved === "delta" || saved === "binance") return saved;
  } catch (_) {}
  return "both";
});
useEffect(() => {
  try {
    localStorage.setItem("dashboardPairExchangeMode", pairExchangeMode);
  } catch (_) {}
}, [pairExchangeMode]);
const { bases: deltaPairBases, count: deltaPairCount, loading: deltaPairsLoading } = useDeltaFutures();
const [selectedClients, setSelectedClients] = useState(() => {
  try {
    const saved = localStorage.getItem("selectedClients");
    if (saved) return JSON.parse(saved);
  } catch (_) {}
  return {};
});
/** All clients from /api/clients (Clients page roster), not only ids on trade rows */
const [clientRoster, setClientRoster] = useState([]);
useEffect(() => {
  localStorage.setItem("selectedClients", JSON.stringify(selectedClients));
}, [selectedClients]);
useEffect(() => {
  localStorage.setItem("liveFilter", JSON.stringify(liveFilter));
}, [liveFilter]);
const [liveRadioMode, setLiveRadioMode] = useState(() => {
  const saved = localStorage.getItem("liveRadioMode");
  return saved === "true";
});
useEffect(() => {
  localStorage.setItem("liveRadioMode", liveRadioMode ? "true" : "false");
}, [liveRadioMode]);
const [filterVisible, setFilterVisible] = useState(() => {
  const saved = localStorage.getItem("filterVisible");
  if (saved === "false") return false;
  return true;
});

useEffect(() => {
  localStorage.setItem("filterVisible", filterVisible ? "true" : "false");
}, [filterVisible]);

// Sync selectedActions when actionRadioMode changes (radio-mode behavior)
useEffect(() => {
  if (actionRadioMode) {
    const selected = Object.keys(selectedActions).find((key) => selectedActions[key]);
    if (selected) {
      const updated = { BUY: false, SELL: false };
      updated[selected] = true;
      setSelectedActions(updated);
      localStorage.setItem("selectedActions", JSON.stringify(updated));
    }
  }
}, [actionRadioMode]);
const [selectedIntervals, setSelectedIntervals] = useState(() => {
  const saved = localStorage.getItem("selectedIntervals");
  return saved
    ? JSON.parse(saved)
    : { "1m": true, "3m": true, "5m": true, "15m": true, "30m": true, "1h": true, "2h": true, "4h": true };
});
  const [selectedMachines, setSelectedMachines] = useState({});
  const [dateKey, setDateKey] = useState(0);

  const applyViewDay = useCallback((day) => {
    const d = moment(day).startOf("day");
    setDayViewActive(true);
    setViewDay(d);
    setFromDate(d.clone());
    setToDate(d.clone().endOf("day"));
    setDateKey((prev) => prev + 1);
  }, []);

  const shiftViewDay = useCallback((delta) => {
    if (!viewDay) return;
    applyViewDay(viewDay.clone().add(delta, "day"));
  }, [viewDay, applyViewDay]);

  const clearViewDay = useCallback(() => {
    setDayViewActive(false);
    setViewDay(null);
    setFromDate(null);
    setToDate(null);
    setDateKey((prev) => prev + 1);
  }, []);

  const onManualDateRangeChange = useCallback(() => {
    setDayViewActive(false);
    setViewDay(null);
  }, []);
  

  const refreshAllData = useCallback(async () => {
    // On GitHub Pages with no API configured, skip requests until api-config.json or build URL is set
    if (isGitHubPagesOrigin() && !getApiBaseUrl()) {
      setTradeData([]);
      setMachines([]);
      setLogData([]);
      setClientData([]);
      setEmaTrends(null);
      setDemoDataHint(null);
      return;
    }
    try {
      setApiUnreachable(false);

      let trades = [];
      try {
        setClosedCacheProgress({ phase: "start", percent: 0, message: "Loading trades…" });
        const tradeResult = await fetchTradesSmart({
          forceFullClosed: forceFullClosedRef.current,
          cachedClosed: closedTradesRef.current,
          cachedMeta: closedMetaRef.current,
          onProgress: (p) => setClosedCacheProgress(p),
          // Show cached closed immediately while running/meta fetch is in flight
          onEarlyData: (closed, meta) => {
            closedTradesRef.current = closed;
            if (meta) closedMetaRef.current = meta;
            setTradeData((prev) => {
              const running = (prev || []).filter((t) => {
                const ty = String(t?.type ?? "");
                return ty === "running" || ty === "hedge_hold" || ty === "assigned" || ty === "assign";
              });
              return mergeRunningAndClosed(running, closed);
            });
          },
          onRunning: (running, closedFromCache) => {
            const closed = (closedFromCache?.length ? closedFromCache : closedTradesRef.current) || [];
            if (closed.length > 0 || running.length > 0) {
              setTradeData(mergeRunningAndClosed(running, closed));
            }
          },
          // First-load pages: show closed as soon as each page arrives
          onClosedPage: (partialClosed, running) => {
            closedTradesRef.current = partialClosed;
            setTradeData(mergeRunningAndClosed(running || [], partialClosed));
          },
        });
        forceFullClosedRef.current = false;

        if (tradeResult.authRequired) {
          setLoggedIn(false);
        } else {
          trades = Array.isArray(tradeResult.trades) ? tradeResult.trades : [];
          closedTradesRef.current = Array.isArray(tradeResult.closed) ? tradeResult.closed : [];
          if (tradeResult.meta) closedMetaRef.current = tradeResult.meta;
          console.log(
            "[DEBUG] Trades received:",
            trades.length,
            "rows",
            tradeResult.stats?.closedMode || (tradeResult.legacy ? "legacy" : "smart"),
            tradeResult.stats?.closedSkipped ? "(closed skipped)" : ""
          );
          setDemoDataHint(tradeResult.demoHint || null);
          if (tradeResult.stats) setClosedCacheStats(tradeResult.stats);
          setTradeData(trades);
        }
      } catch (tradeErr) {
        console.error("[tradesCache] Smart fetch failed, trying legacy /api/trades:", tradeErr);
        forceFullClosedRef.current = false;
        const tradeRes = await apiFetch("/api/trades");
        if (tradeRes.status === 401) {
          setLoggedIn(false);
        } else {
          const tradeJson = tradeRes.ok ? await tradeRes.json() : { trades: [] };
          trades = Array.isArray(tradeJson.trades) ? tradeJson.trades : [];
          console.log("[DEBUG] Trades received (fallback):", trades.length, "rows");
          setDemoDataHint(tradeJson._meta?.demoData ? tradeJson._meta.hint || null : null);
          setTradeData(trades);
        }
      } finally {
        setClosedCacheProgress(null);
      }

      // Use base path so logs.json works on GitHub Pages (e.g. /lab_live/logs.json)
      const logsPath = `${(import.meta.env.BASE_URL || "/").replace(/\/?$/, "/")}logs.json`;
      const logRes = await fetch(logsPath).catch(() => ({ ok: false }));
      const logJson = logRes.ok ? await logRes.json() : { logs: [] };
      const logs = Array.isArray(logJson?.logs) ? logJson.logs : [];

      // Fetch EMA trend data (cache-bust so last_updated is fresh)
      console.log("[API DEBUG] fetch /api/pairstatus");
      const emaRes = await apiFetch(`/api/pairstatus?_=${Date.now()}`);
      const emaJson = emaRes.ok ? await emaRes.json() : null;
      setEmaTrends(emaJson);

      // Fetch Auto Execute (liveautoactive) status — buyActive, sellActive
      try {
        console.log("[API DEBUG] fetch /api/auto-execute");
        const autoRes = await apiFetch("/api/auto-execute");
        const autoJson = autoRes.ok ? await autoRes.json() : null;
        if (autoJson && typeof autoJson.buyActive === "boolean" && typeof autoJson.sellActive === "boolean") {
          setAutoExecuteMode({ buyActive: autoJson.buyActive, sellActive: autoJson.sellActive });
        } else if (autoJson && typeof autoJson.active === "boolean") {
          setAutoExecuteMode({ buyActive: autoJson.active, sellActive: autoJson.active });
        } else {
          setAutoExecuteMode(null);
        }
      } catch {
        setAutoExecuteMode(null);
      }

      // Fetch Manage Auto Position (enabled + side: BUY | SELL | BOTH | NONE)
      try {
        const mapRes = await apiFetch("/api/manage-auto-position");
        const mapJson = mapRes.ok ? await mapRes.json() : null;
        const sideToBuySell = (side) => {
          const s = (side == null ? "BOTH" : String(side)).trim().toUpperCase();
          if (s === "BUY") return { buyActive: true, sellActive: false };
          if (s === "SELL") return { buyActive: false, sellActive: true };
          if (s === "NONE") return { buyActive: false, sellActive: false };
          return { buyActive: true, sellActive: true };
        };
        if (mapJson && typeof mapJson.enabled === "boolean") {
          setManageAutoPosition(mapJson.enabled);
          setManageAutoPositionSides(sideToBuySell(mapJson.side));
        } else {
          setManageAutoPosition(false);
          setManageAutoPositionSides({ buyActive: true, sellActive: true });
        }
      } catch {
        setManageAutoPosition(false);
        setManageAutoPositionSides({ buyActive: true, sellActive: true });
      }

      let rosterClients = [];
      try {
        const clientsRes = await apiFetch("/api/clients");
        const clientsPayload = clientsRes.ok ? await clientsRes.json().catch(() => ({})) : {};
        rosterClients = Array.isArray(clientsPayload?.clients) ? clientsPayload.clients : [];
        setClientRoster(rosterClients);
      } catch {
        setClientRoster([]);
      }

      // Machines + signals: unique values from trade rows (no separate /api/machines)
      const machinesFromTrades = deriveMachinesFromTrades(trades, toMachineKey);
      const signalKeys = deriveSignalsFromTrades(trades);

      setMachines(machinesFromTrades);
      setTradeData(trades);
      setLogData(logs);
      setClientData(machinesFromTrades);

      setSelectedMachines((prev) => {
        const merged = mergeFilterSelections(
          machinesFromTrades.map((m) => toMachineKey(m.machineid)),
          prev,
          true
        );
        localStorage.setItem("selectedMachines", JSON.stringify(merged));
        return merged;
      });

      setSelectedSignals((prev) => {
        const merged = mergeFilterSelections(signalKeys, collapseSignalSelectionMap(prev), true);
        localStorage.setItem("selectedSignals", JSON.stringify(merged));
        return merged;
      });
      const hasHouseTrades = trades.some((t) => tradeClientId(t) <= 0);
      const clientIds = Array.from(
        new Set([
          ...trades
            .map((t) => tradeClientId(t))
            .filter((id) => id > 0)
            .map(String),
          ...rosterClients.map((c) => String(c.id)).filter((id) => id && id !== "undefined"),
          ...(hasHouseTrades ? ["0"] : []),
        ])
      );
      setSelectedClients((prev) => {
        const merged = mergeFilterSelections(clientIds, prev, true);
        localStorage.setItem("selectedClients", JSON.stringify(merged));
        return merged;
      });

      // Clear CORS error if we got data successfully
      if (corsError && trades.length > 0) {
        console.log("[DEBUG] ✅ CORS error cleared - data loaded successfully");
        setCorsError(false);
      }

      const countsByMachine = trades.reduce((acc, t) => {
        const k = toMachineKey(t.machineid) || "unknown";
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, {});
      console.log("[DEBUG] Machines from trades:", machinesFromTrades.map((m) => toMachineKey(m.machineid)));
      console.log("[DEBUG] Signals from trades:", signalKeys);
      console.log("[DEBUG] Counts by machine from trades:", countsByMachine);
    } catch (error) {
      setTradeData([]);
      setDemoDataHint(null);
      if (isLocalhostOrigin()) {
        setApiUnreachable(true);
        if (!getLocalhostUseCloudFallback()) setLocalServerDown(true);
      } else if (isGitHubPagesOrigin()) {
        const currentApiBase = getApiBaseUrl();
        console.log("[DEBUG] GitHub Pages error - current API base:", currentApiBase);
        setApiUnreachable(true);
        if (typeof loadRuntimeApiConfig === "function") {
          loadRuntimeApiConfig().then(() => setTimeout(() => refreshAllData(), 2000));
        }
      }
    }
  }, [toMachineKey]);

  const handleRefreshBinance = useCallback(async () => {
    if (binanceRefreshing) return;
    setBinanceRefreshing(true);
    setExchangeSyncNotice("");
    try {
      const res = await apiFetch("/api/sync-open-positions", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setExchangeSyncNotice(body.message || body.error || res.statusText || "Sync failed");
      } else {
        const n = body.positions_count ?? 0;
        const ins = body.inserted_count ?? 0;
        const upd = body.updated_count ?? 0;
        const extra = (body.errors && body.errors.length) ? ` (${body.errors.length} errors)` : "";
        setExchangeSyncNotice(`${body.message || "Synced"} | open=${n} updated=${upd} inserted=${ins}${extra}`);
      }
      setBinanceRefreshNonce((n) => n + 1);
      const runRes = await apiFetch(`/api/trades/running?_=${Date.now()}`);
      const runJson = runRes.ok ? await runRes.json().catch(() => ({})) : {};
      const running = Array.isArray(runJson.trades) ? runJson.trades : [];
      const fromSync = Array.isArray(body.positions) ? body.positions : [];
      if (running.length) {
        const closed = closedTradesRef.current || [];
        const merged = mergeRunningAndClosed(running, closed);
        const withLive = await tradesWithLiveExchangeOverlay(merged, fromSync);
        setTradeData(withLive);
        const applied = withLive.filter(
          (t) => isRunningTrade(t) && isExchangeSyncTrade(t) && parseFloat(t.investment) > 0
        ).length;
        if (applied) {
          setExchangeSyncNotice((msg) => `${msg || "Synced"} | live values on ${applied} row(s)`);
        }
      }
    } catch (e) {
      setExchangeSyncNotice(e?.message || String(e));
    } finally {
      setBinanceRefreshing(false);
    }
  }, [binanceRefreshing, refreshAllData]);

  const toggleAutoExecuteBuy = useCallback(async (password = "") => {
    if (!autoExecuteMode) return;
    const next = !autoExecuteMode.buyActive;
    try {
      const res = await apiFetch("/api/auto-execute/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buyActive: next, sellActive: autoExecuteMode.sellActive, password: (password || "").trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || "Failed to update auto position");
      if (res.ok && data.buyActive !== undefined && data.sellActive !== undefined) {
        setAutoExecuteMode({ buyActive: data.buyActive, sellActive: data.sellActive });
      }
    } catch (e) {
      throw e;
    }
  }, [autoExecuteMode]);

  const toggleAutoExecuteSell = useCallback(async (password = "") => {
    if (!autoExecuteMode) return;
    const next = !autoExecuteMode.sellActive;
    try {
      const res = await apiFetch("/api/auto-execute/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buyActive: autoExecuteMode.buyActive, sellActive: next, password: (password || "").trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || "Failed to update auto position");
      if (res.ok && data.buyActive !== undefined && data.sellActive !== undefined) {
        setAutoExecuteMode({ buyActive: data.buyActive, sellActive: data.sellActive });
      }
    } catch (e) {
      throw e;
    }
  }, [autoExecuteMode]);

  const toggleManagePositionBuy = useCallback(async (password = "") => {
    if (!manageAutoPositionSides) return;
    const nextBuy = !manageAutoPositionSides.buyActive;
    const nextSell = manageAutoPositionSides.sellActive;
    try {
      const res = await apiFetch("/api/manage-auto-position/set-side", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buyActive: nextBuy, sellActive: nextSell, password: (password || "").trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || "Failed to update manage position");
      if (res.ok && data.ok) {
        setManageAutoPositionSides({
          buyActive: !!data.buyActive,
          sellActive: !!data.sellActive,
        });
      }
    } catch (e) {
      throw e;
    }
  }, [manageAutoPositionSides]);

  const toggleManagePositionSell = useCallback(async (password = "") => {
    if (!manageAutoPositionSides) return;
    const nextBuy = manageAutoPositionSides.buyActive;
    const nextSell = !manageAutoPositionSides.sellActive;
    try {
      const res = await apiFetch("/api/manage-auto-position/set-side", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buyActive: nextBuy, sellActive: nextSell, password: (password || "").trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || "Failed to update manage position");
      if (res.ok && data.ok) {
        setManageAutoPositionSides({
          buyActive: !!data.buyActive,
          sellActive: !!data.sellActive,
        });
      }
    } catch (e) {
      throw e;
    }
  }, [manageAutoPositionSides]);

  const toggleManagePositionEnabled = useCallback(async (password = "") => {
    if (!manageAutoPositionSides) return;
    try {
      const res = await apiFetch("/api/manage-auto-position/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          buyActive: !!manageAutoPositionSides.buyActive,
          sellActive: !!manageAutoPositionSides.sellActive,
          password: (password || "").trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || "Failed to update manage position");
      if (res.ok && typeof data.enabled === "boolean") {
        setManageAutoPosition(data.enabled);
        if (typeof data.side === "string") {
          const s = data.side.trim().toUpperCase();
          if (s === "BUY") setManageAutoPositionSides({ buyActive: true, sellActive: false });
          else if (s === "SELL") setManageAutoPositionSides({ buyActive: false, sellActive: true });
          else if (s === "NONE") setManageAutoPositionSides({ buyActive: false, sellActive: false });
          else setManageAutoPositionSides({ buyActive: true, sellActive: true });
        }
      }
    } catch (e) {
      throw e;
    }
  }, [manageAutoPositionSides]);

  const openToolbarPasswordPrompt = useCallback((action, title, description) => {
    setToolbarPassword("");
    setToolbarPasswordError("");
    setToolbarPasswordSubmitting(false);
    setToolbarPasswordPrompt({ action, title, description });
  }, []);

  const handleClearOrphanOrders = useCallback(() => {
    const exchanges = Object.entries(selectedExchanges || {})
      .filter(([, on]) => on)
      .map(([k]) => k);
    if (!exchanges.length) {
      setExchangeSyncNotice("Select at least one exchange (Binance or Delta).");
      return;
    }
    const enabledClients = Object.entries(selectedClients || {})
      .filter(([, on]) => on !== false)
      .map(([id]) => String(id));
    const run = async () => {
      const exchangeSet = new Set(exchanges.map((x) => String(x).toLowerCase()));
      let clientIdsForApi = enabledClients.length ? enabledClients : undefined;
      try {
        const clientsRes = await apiFetch("/api/clients");
        const clientsPayload = clientsRes.ok ? await clientsRes.json().catch(() => ({})) : {};
        const roster = Array.isArray(clientsPayload?.clients) ? clientsPayload.clients : [];
        if (roster.length) {
          const allow = new Set(clientIdsForApi?.length ? clientIdsForApi : roster.map((c) => String(c.id)));
          const eligible = roster.filter((c) => {
            if (!allow.has(String(c.id))) return false;
            const venues = new Set(
              (c.accounts || [])
                .map((a) => String(a?.exchange || a?.venue || "").toLowerCase())
                .filter(Boolean)
            );
            return [...exchangeSet].some((ex) => venues.has(ex));
          });
          if (clientIdsForApi?.length && eligible.length === 0) {
            const exLabel = [...exchangeSet].join(" / ");
            setExchangeSyncNotice(
              `No checked client has ${exLabel} keys. Loveleet Koti is Binance-only; for Delta stops enable LAB Main under Client (or Client → All).`
            );
            return;
          }
          if (eligible.length) clientIdsForApi = eligible.map((c) => String(c.id));
        }
      } catch (_) {
        /* proceed with raw client_ids */
      }
      openToolbarPasswordPrompt(
      async (password) => {
        setClearOrphanOrdersBusy(true);
        setExchangeSyncNotice("");
        try {
          const res = await apiFetch("/api/clear-orphan-orders", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              password: (password || "").trim(),
              exchanges,
              client_ids: clientIdsForApi,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data?.ok === false) {
            throw new Error(data?.message || data?.error || res.statusText || "Clear order failed");
          }
          const extra = Array.isArray(data.errors) && data.errors.length ? ` (${data.errors.length} warnings)` : "";
          setExchangeSyncNotice(`${data.message || "Orphan orders cleared"}${extra}`);
          setBinanceRefreshNonce((n) => n + 1);
        } finally {
          setClearOrphanOrdersBusy(false);
        }
      },
      "Clear orphan orders",
      "Cancel stop and take-profit orders on pairs with no open position, for the selected exchange(s) and client(s). Running positions are not touched."
    );
    };
    void run();
  }, [selectedExchanges, selectedClients, openToolbarPasswordPrompt]);

  const closeToolbarPasswordPrompt = useCallback(() => {
    if (toolbarPasswordSubmitting) return;
    setToolbarPasswordPrompt(null);
    setToolbarPassword("");
    setToolbarPasswordError("");
  }, [toolbarPasswordSubmitting]);

  const handleToolbarPasswordConfirm = useCallback(async () => {
    const password = (toolbarPassword || "").trim();
    if (!password) {
      setToolbarPasswordError("Enter password");
      return;
    }
    if (!toolbarPasswordPrompt?.action) return;
    setToolbarPasswordSubmitting(true);
    setToolbarPasswordError("");
    try {
      await toolbarPasswordPrompt.action(password);
      setToolbarPasswordPrompt(null);
      setToolbarPassword("");
    } catch (e) {
      setToolbarPasswordError(e?.message || "Failed");
    } finally {
      setToolbarPasswordSubmitting(false);
    }
  }, [toolbarPassword, toolbarPasswordPrompt]);

  const handleFlushClosedCache = useCallback(async () => {
    const ok = window.confirm(
      "Delete the server closed-trades JSON file and rebuild it from the database?"
    );
    if (!ok) return;
    await flushClosedCache();
    closedTradesRef.current = [];
    closedMetaRef.current = null;
    setClosedCacheStats(null);
    forceFullClosedRef.current = true;
    refreshAllData();
  }, [refreshAllData]);

  useEffect(() => {
    refreshAllData();
  }, [refreshAllData]);

  // After login (or restored session), fetch trades — mount refresh often runs before the session cookie exists
  useEffect(() => {
    if (authChecking || !isLoggedIn) return;
    refreshAllData();
  }, [isLoggedIn, authChecking, refreshAllData]);

  // When api-config.json loads (fixed API URL), refresh data
  useEffect(() => {
    const onConfigLoaded = () => {
      setApiBaseForBanner(getApiBaseUrl());
      refreshAllData();
    };
    window.addEventListener("api-config-loaded", onConfigLoaded);
    return () => window.removeEventListener("api-config-loaded", onConfigLoaded);
  }, [refreshAllData]);

  // Debug: log machine coverage and trade counts (raw vs filtered)
const filteredTradeData = useMemo(() => {
  if (!Array.isArray(tradeData)) return [];
  const isSelected = (map, key) => {
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : true; // default allow unknown keys
  };
 
  const activeViewDay = dayViewActive
    ? resolveActiveViewDay(viewDay, fromDate, toDate, true)
    : resolveActiveViewDay(viewDay, fromDate, toDate, false);

  const baseFiltered = tradeData.filter(trade => {
    if (dayViewActive && !activeViewDay) return false;

    if (!includeMinClose && trade.min_close === "Min_close") return false;
    const signalKey = normalizeSignalFrom(tradeSignalFrom(trade));
    const isExchangeSync = String(signalKey).toLowerCase() === "exchange_sync";
    const isSignalSelected = isSelected(selectedSignals, signalKey);
    const isMachineSelected = isSelected(selectedMachines, toMachineKey(trade.machineid));
    const isIntervalSelected = isSelected(selectedIntervals, trade.interval);
    const isActionSelected = isSelected(selectedActions, trade.action);
    if (!(isSignalSelected && isMachineSelected && isIntervalSelected && isActionSelected)) {
      return false;
    }

    // Client / exchange / LIVE apply only to exchange_sync.
    // composite_4h_native (and other operator signals) always show when their Signal box is on.
    if (isExchangeSync) {
      const isLive = true;
      if (liveFilter.true && liveFilter.false) {
        // both
      } else if (liveFilter.true && !isLive) {
        return false;
      } else if (liveFilter.false && isLive) {
        return false;
      } else if (!liveFilter.true && !liveFilter.false) {
        return false;
      }
      const anyExchangeOn = Boolean(selectedExchanges?.binance || selectedExchanges?.delta);
      if (anyExchangeOn && !selectedExchanges[tradeVenue(trade)]) {
        return false;
      }
      const cid = tradeClientId(trade);
      const cidKey = cid > 0 ? String(cid) : "0";
      const enabledClients = Object.entries(selectedClients || {})
        .filter(([, on]) => on === true)
        .map(([id]) => String(id));
      if (enabledClients.length && !enabledClients.includes(cidKey)) {
        return false;
      }
    }

    const candleTime = trade.candel_time || trade.candle_time || trade.created_at;
    const isOpenTrade = isRunningLikeTrade(trade);
    if (activeViewDay) {
      if (!matchesSingleDayView(trade, activeViewDay)) return false;
    } else if (!dayViewActive && (fromDate || toDate) && !isOpenTrade) {
      // Open/hedge_hold (including exchange_sync) stay visible; date range is for closed history.
      if (!candleTime) return false;
      const tradeTime = moment(candleTime);
      const isDateInRange =
        (!fromDate || tradeTime.isSameOrAfter(fromDate)) &&
        (!toDate || tradeTime.isSameOrBefore(toDate));
      if (!isDateInRange) return false;
    }

    if (!activeViewDay && !isOpenTrade && !candleTime) return false;
    if (activeViewDay && !candleTime) {
      const type = getTradeType(trade);
      const needsCandle = !isRunningLikeTrade(trade) && !isClosedTradeType(trade);
      if (needsCandle) return false;
      if (isClosedTradeType(trade) && !getTradeCloseMoment(trade)) return false;
    }

    if (pairExchangeMode !== "both" && deltaPairBases.size) {
      const sym = getRobustSymbolOptional(trade.pair || trade.symbol);
      if (sym) {
        const onDelta = isDeltaListed(sym, deltaPairBases);
        if (pairExchangeMode === "delta" && !onDelta) return false;
        if (pairExchangeMode === "binance" && onDelta) return false;
      }
    }

    return true;
  });

  return baseFiltered;
}, [tradeData, selectedSignals, selectedMachines, selectedIntervals, selectedActions, fromDate, toDate, viewDay, dayViewActive, includeMinClose, fontSizeLevel, liveFilter, selectedExchanges, selectedClients, pairExchangeMode, deltaPairBases]);

// Debug: log machine coverage and trade counts (raw vs filtered)
useEffect(() => {
  if (!machines.length && !tradeData.length) return;
  const uniqueIntervals = Array.from(new Set(tradeData.map(t => t.interval)));
  const uniqueSignals = Array.from(new Set(tradeData.map(t => t.signalfrom)));
  const uniqueActions = Array.from(new Set(tradeData.map(t => t.action)));
  const countsRaw = tradeData.reduce((acc, t) => {
    const k = toMachineKey(t.machineid) || "unknown";
    acc[k] = (acc[k] || 0) + 1;
    return acc;
  }, {});
  const countsFiltered = filteredTradeData.reduce((acc, t) => {
    const k = toMachineKey(t.machineid) || "unknown";
    acc[k] = (acc[k] || 0) + 1;
    return acc;
  }, {});
  console.log("[DEBUG][Machines] API machines:", machines.map(m => toMachineKey(m.machineid)));
  console.log("[DEBUG][Machines] Selected map:", selectedMachines);
  console.log("[DEBUG][Trades] Raw counts by machine:", countsRaw);
  console.log("[DEBUG][Trades] Filtered counts by machine:", countsFiltered);
  console.log("[DEBUG][Trades] Unique intervals:", uniqueIntervals);
  console.log("[DEBUG][Trades] Unique signals:", uniqueSignals);
  console.log("[DEBUG][Trades] Unique actions:", uniqueActions);
}, [machines, tradeData, filteredTradeData, selectedMachines, toMachineKey]);

const getFilteredForTitle = useMemo(() => {
  const memo = {};


  (filteredTradeData || []).forEach((trade) => {
    const pushTo = (key) => {
      if (!memo[key]) memo[key] = [];
      memo[key].push(trade);  // ✅ Only push raw trade here
    };

    pushTo("Total_Trades");

    if (trade.type === "close") pushTo("Profit_+_Loss_=_Closed_Profit $");
    if (trade.type === "running" || trade.type === "hedge_hold") pushTo("Profit_+_Loss_=_Running_Profit $");
    if (["assign", "running", "close", "hedge_hold"].includes(trade.type)) pushTo("Assign_/_Running_/_Closed Count");

    if (trade.action === "BUY" && (trade.type === "running" || trade.type === "hedge_hold")) {
      pushTo("Running_/_Total_Buy");
    }

    if (trade.action === "SELL" && (trade.type === "running" || trade.type === "hedge_hold")) {
      pushTo("Running_/_Total_Sell");
    }

    const isHedge = parseHedge(trade.hedge);
    const isHedge11 = parseBoolean(trade.hedge_1_1_bool);
    const isCommisionJourney = parseBoolean(trade.commision_journey);
    const isProfitJourney = parseBoolean(trade.profit_journey);
    
    if (isCommisionJourney && trade.pl_after_comm > 0 && !isProfitJourney && (trade.type === "running" || trade.type === "hedge_hold")) pushTo("Comission_Point_Crossed");
    if (isProfitJourney && trade.pl_after_comm > 0 && (trade.type === "running" || trade.type === "hedge_hold")) pushTo("Profit_Journey_Crossed");
    if (trade.pl_after_comm < 0 && (trade.type === "running" || trade.type === "hedge_hold")) pushTo("Below_Commision_Point");

    if (trade.type === "close" && isCommisionJourney && !isProfitJourney) pushTo("Closed_After_Comission_Point");
    if (trade.type === "close" && trade.pl_after_comm < 0) pushTo("Close_in_Loss");
    if (isHedge) pushTo("Total_Hedge");
    if (isHedge && (trade.type === "running" || trade.type === "hedge_hold")) pushTo("Hedge_Running_pl");
    if (isHedge && trade.type === "close") pushTo("Hedge_Closed_pl");

    if (trade.type === "close" && trade.pl_after_comm > 0) pushTo("Close_in_Profit");
    if (trade.type === "close" && isProfitJourney) pushTo("Close_After_Profit_Journey");
    if (trade.type === "close" && isCommisionJourney && trade.pl_after_comm < 0) pushTo("Close_Curve_in_Loss");

    if (trade.type === "close" && trade.min_close === "Min_close") {
      if (trade.pl_after_comm > 0) pushTo("Min_Close_Profit");
      if (trade.pl_after_comm < 0) pushTo("Min_Close_Loss");
    }

    // Closed Stats
    if (trade.type === "close") {
      pushTo("Total_Closed_Stats");
      pushTo("Closed_Count_Stats");
      
      if (isDirectClosedTrade(trade)) pushTo("Direct_Closed_Stats");
    }
    
    if (isHedgeClosedTrade(trade)) {
      pushTo("Hedge_Closed_Stats");
    }
    
    // Running Stats
    if (trade.type === "running" || trade.type === "hedge_hold") {
      pushTo("Total_Running_Stats");
      const isHedgeEffective = tradeVenue(trade) === "binance" && (isHedge || trade.type === "hedge_hold");
      if (!isHedgeEffective) {
        pushTo("Direct_Running_Stats");
      }
      if (isHedgeEffective && !isHedge11) {
        pushTo("Hedge_Running_Stats");
      }
    }
    
    // Hedge on Hold (trades that are hedge and running)
    if ((isHedge || trade.type === "hedge_hold") && isHedge11 && (trade.type === "running" || trade.type === "hedge_hold")) pushTo("Hedge_on_Hold");
    
    // Total Stats (all trades)
    pushTo("Total_Stats");
    
    // Assigned trades: include new assigns and backend-closed assigns
    if (trade.type === "assign" || trade.type === "back_close") pushTo("Assigned_New");
    



    if (isHedge) pushTo("Hedge_Stats");

    // --- ADD: Buy_Sell_Stats logic
    if (["BUY", "SELL"].includes(trade.action)) pushTo("Buy_Sell_Stats");

    // --- ADD: Journey_Stats logic (fix missing)
    if ((trade.type === "running" || trade.type === "hedge_hold") && trade.pl_after_comm > 0 && isProfitJourney) pushTo("Journey_Stats_Running");
    if ((trade.type === "running" || trade.type === "hedge_hold") && trade.pl_after_comm > 0 && isCommisionJourney && !isProfitJourney) pushTo("Journey_Stats_Running");
    if ((trade.type === "running" || trade.type === "hedge_hold") && trade.pl_after_comm < 0) pushTo("Journey_Stats_Running");
  });

  
  return memo;
}, [filteredTradeData]);

  // Signals list available in current filtered data (for settings UI)
  const clientsForFilter = useMemo(() => {
    const map = new Map();
    (Array.isArray(clientRoster) ? clientRoster : []).forEach((c) => {
      const id = c?.id != null ? String(c.id) : "";
      if (!id) return;
      const name =
        [c.first_name, c.last_name].filter(Boolean).join(" ").trim() ||
        tradeClientName({ client_id: id, client_name: c.name }) ||
        `Client ${id}`;
      map.set(id, name);
    });
    (Array.isArray(tradeData) ? tradeData : []).forEach((t) => {
      const id = tradeClientId(t);
      if (id <= 0) {
        map.set("0", "House");
        return;
      }
      const sid = String(id);
      if (!map.has(sid)) map.set(sid, tradeClientName(t) || `Client ${id}`);
    });
    return Array.from(map.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [clientRoster, tradeData]);

  const availableSignals = useMemo(() => {
    const set = new Set(
      (Array.isArray(filteredTradeData) ? filteredTradeData : [])
        .map((t) => normalizeSignalFrom(tradeSignalFrom(t)))
        .filter(Boolean)
    );
    return Array.from(set);
  }, [filteredTradeData]);

  const tradeTimeForKey = (t) =>
    t.fetcher_trade_time ||
    t.Fetcher_Trade_time ||
    t.fetch_time ||
    t.candel_time ||
    t.candle_time ||
    t.timestamp ||
    t.created_at;

  // Stable key for “already on screen” tracking (does not flip when unique_id arrives later)
  const tradeSeenKey = (t) => {
    const tm = tradeTimeForKey(t);
    const pair = (t.pair || t.Pair || t.symbol || "").toString();
    const action = (t.action || t.Action || "").toString();
    if (tm) return `ts:${String(tm)}|${pair}|${action}`;
    const uid = t.unique_id || t.Unique_ID || t.uid;
    if (uid) return `uid:${String(uid)}`;
    return `fallback:${pair}|${action}`;
  };

  const tradeAnnounceKeys = (t) => {
    const keys = [];
    const uid = t.unique_id || t.Unique_ID || t.uid;
    if (uid) keys.push(`uid:${String(uid)}`);
    const tm = tradeTimeForKey(t);
    const pair = (t.pair || t.Pair || t.symbol || "").toString();
    const action = (t.action || t.Action || "").toString();
    if (tm || pair || action) keys.push(`ts:${String(tm)}|${pair}|${action}`);
    const seen = tradeSeenKey(t);
    if (seen && !keys.includes(seen)) keys.push(seen);
    return keys.length ? keys : [tradeSeenKey(t)];
  };

  const isTradeAnnounced = (t) =>
    tradeAnnounceKeys(t).some((k) => announcedMapRef.current.has(k));

  const markTradeAnnounced = (t) => {
    const now = Date.now();
    tradeAnnounceKeys(t).forEach((k) => announcedMapRef.current.set(k, now));
  };

  const tradeKey = tradeSeenKey;

  // Subset: new direct running trades within N hours (based on candel_time and current filters)
  const newDirectRunning = useMemo(() => {
    const hours = Number(soundSettings?.newTradeWindowHours || 4);
    // Window is evaluated in IST
    const nowIst = moment.utc().utcOffset(330);
    return (filteredTradeData || []).filter(t => {
      const isHedgeEffective = parseHedge(t.hedge) || t.type === "hedge_hold";
      // Only direct pure running trades (exclude hedge_hold regardless of flag)
      const isDirectRunning = (t.type === "running") && !isHedgeEffective;
      if (!isDirectRunning) return false;
      // Prefer Fetcher (UTC) time, then fallbacks
      const ts =
        t.fetcher_trade_time ||
        t.Fetcher_Trade_time ||
        t.fetch_time ||
        t.candel_time ||
        t.candle_time ||
        t.timestamp ||
        t.created_at;
      if (!ts) return false;
      // Convert UTC -> IST for window comparison
      const mIst = moment.utc(ts).utcOffset(330);
      if (!mIst.isValid()) return false;
      return nowIst.diff(mIst, "hours", true) <= hours;
    });
  }, [filteredTradeData, soundSettings]);

  // Persist announced keys to avoid repeat after refresh
  const ANNOUNCED_STORAGE_KEY = "announcedTradeKeysV1";
  const announcedMapRef = useRef(new Map()); // key -> timestamp
  useEffect(() => {
    try {
      const raw = localStorage.getItem(ANNOUNCED_STORAGE_KEY);
      if (raw) {
        const obj = JSON.parse(raw);
        const now = Date.now();
        const sevenDays = 7 * 24 * 3600 * 1000;
        Object.entries(obj || {}).forEach(([k, ts]) => {
          if (typeof ts === "number" && now - ts < sevenDays) {
            announcedMapRef.current.set(k, ts);
          }
        });
      }
    } catch {}
  }, []);
  const persistAnnounced = () => {
    const entries = Array.from(announcedMapRef.current.entries()).sort((a,b)=>b[1]-a[1]).slice(0,5000);
    try { localStorage.setItem(ANNOUNCED_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries))); } catch {}
  };

  const tradeNotifyAllowed = useCallback(
    (t) => {
      const action = String(t.action || "").toUpperCase();
      const signal = String(t.signalfrom || t.signalFrom || "");
      if (soundSettings?.announceActions && soundSettings.announceActions[action] === false) return false;
      if (
        soundSettings?.announceSignals &&
        Object.keys(soundSettings.announceSignals).length &&
        soundSettings.announceSignals[signal] === false
      ) {
        return false;
      }
      return true;
    },
    [soundSettings]
  );

  const pushNewTradeToast = useCallback(
    (t) => {
      const announceKeys = new Set(tradeAnnounceKeys(t));
      const id = ++newTradeToastIdRef.current;
      const pair = (t.pair || t.Pair || t.symbol || "?").toString().toUpperCase();
      const action = String(t.action || "").toUpperCase();
      const signal = String(t.signalfrom || t.signalFrom || "").trim();
      setNewTradeToasts((prev) => {
        const dup = prev.some((x) =>
          tradeAnnounceKeys(x.trade).some((k) => announceKeys.has(k))
        );
        if (dup) return prev;
        return [...prev.slice(-5), { id, pair, action, signal, ts: Date.now(), trade: t }];
      });
      if (soundSettings?.browserNotify && typeof Notification !== "undefined") {
        if (Notification.permission === "granted") {
          try {
            new Notification(`New ${action} · ${pair}`, {
              body: signal || "Direct running trade",
              tag: tradeKey(t),
            });
          } catch (_) {}
        }
      }
    },
    [soundSettings]
  );

  const dismissNewTradeToast = useCallback((id) => {
    setNewTradeToasts((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const openNewTradeFromToast = useCallback((toast) => {
    setSelectedBox("Direct_Running_New");
    setActiveSubReport("running");
    dismissNewTradeToast(toast.id);
    setTimeout(() => {
      const section = document.getElementById("tableViewSection");
      if (section) section.scrollIntoView({ behavior: "smooth" });
    }, 0);
  }, [dismissNewTradeToast]);

  useEffect(() => {
    if (!newTradeToasts.length) return;
    const tick = setInterval(() => {
      const now = Date.now();
      setNewTradeToasts((prev) => prev.filter((x) => now - x.ts < 15000));
    }, 1000);
    return () => clearInterval(tick);
  }, [newTradeToasts.length]);

  // Play one notification honoring settings
  const playNotification = (t) => {
    if (!soundSettings?.enabled) return;
    if (!tradeNotifyAllowed(t)) return;
    const action = String(t.action || "").toUpperCase();
    const signal = String(t.signalfrom || "");
    const volume = Math.max(0, Math.min(1, Number(soundSettings.volume || 0.7)));
    if (soundSettings.mode === "audio") {
      const url = soundSettings.audioUrls?.[action];
      if (url) {
        try { const audio = new Audio(url); audio.volume = volume; audio.play().catch(()=>{}); } catch {}
        return;
      }
    }
    try {
      const phrase = `${action === "BUY" ? "Buy" : action === "SELL" ? "Sell" : action} from ${signal || "signal"}`;
      const u = new SpeechSynthesisUtterance(phrase);
      u.volume = volume;
      window.speechSynthesis.speak(u);
    } catch {}
  };

  // Notify only for trades that appear after the first snapshot (not everything on page load)
  const seenSubsetRef = useRef(new Set());
  const newTradeNotifyReadyRef = useRef(false);
  useEffect(() => {
    const subset = Array.isArray(newDirectRunning) ? newDirectRunning : [];
    const subsetKeys = new Set(subset.map(tradeSeenKey));
    const newOnes = subset.filter((t) => !seenSubsetRef.current.has(tradeSeenKey(t)));
    seenSubsetRef.current = subsetKeys;

    if (!newTradeNotifyReadyRef.current) {
      newTradeNotifyReadyRef.current = true;
      return;
    }

    const toAnnounce = newOnes.filter((t) => !isTradeAnnounced(t));
    if (!toAnnounce.length) return;
    toAnnounce.forEach((t) => {
      if (!tradeNotifyAllowed(t)) return;
      markTradeAnnounced(t);
      if (soundSettings?.visualNotify !== false) {
        pushNewTradeToast(t);
      }
      playNotification(t);
    });
    persistAnnounced();
  }, [newDirectRunning, soundSettings, tradeNotifyAllowed, pushNewTradeToast]);

useEffect(() => {
  // 🔹 Total Investment Calculation
  const totalInvestment = filteredTradeData.reduce((sum, trade) => sum + (trade.investment || 0), 0);
  let investmentAvailable = 50000 - totalInvestment;
  investmentAvailable = investmentAvailable < 0 ? 0 : investmentAvailable; // ✅ Prevent negative values

  const closePlus = filteredTradeData
    .filter(trade => isDirectClosedTrade(trade) && getTradePl(trade) > 0)
    .reduce((sum, trade) => sum + getTradePl(trade), 0);
  const closeMinus = filteredTradeData
    .filter(trade => isDirectClosedTrade(trade) && getTradePl(trade) < 0)
    .reduce((sum, trade) => sum + getTradePl(trade), 0);
  const runningPlusFiltered = filteredTradeData
    .filter(trade => {
      const isHedgeEffective = parseHedge(trade.hedge) || trade.type === "hedge_hold";
      return trade.pl_after_comm > 0 && trade.type === "running" && !isHedgeEffective;
    });
  const runningMinusFiltered = filteredTradeData
    .filter(trade => {
      const isHedgeEffective = parseHedge(trade.hedge) || trade.type === "hedge_hold";
      return trade.pl_after_comm < 0 && trade.type === "running" && !isHedgeEffective;
    });

  const runningPlus = runningPlusFiltered.reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0);
  const runningMinus = runningMinusFiltered.reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0);
  const closedProfit = filteredTradeData
      .filter(trade => trade.type === "close")
      .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0);
  const runningProfit = filteredTradeData
    .filter(trade => {
      const isHedgeEffective = parseHedge(trade.hedge) || trade.type === "hedge_hold";
      return trade.type === "running" && !isHedgeEffective;
    })
    .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0);

  const buyRunningDirect = filteredTradeData.filter(t => {
    const isHedgeEffective = parseHedge(t.hedge) || t.type === "hedge_hold";
    return t.action === "BUY" && t.type === "running" && !isHedgeEffective;
  }).length;
  const buyRunningHedge = filteredTradeData.filter(t => {
    const isHedgeEffective = parseHedge(t.hedge) || t.type === "hedge_hold";
    return t.action === "BUY" && (t.type === "running" || t.type === "hedge_hold") && isHedgeEffective;
  }).length;
  const buyRunningCloseD = filteredTradeData.filter(t => t.action === "BUY" && t.type === "close").length ;
  const buyRunningCloseH = filteredTradeData.filter(t => t.action === "BUY" && t.type === "hedge_close").length ;
  const buyRunningClose = buyRunningCloseD + buyRunningCloseH;


  const buyTotal = filteredTradeData.filter(t => t.action === "BUY").length;
  const sellRunningDirect = filteredTradeData.filter(t => {
    const isHedgeEffective = parseHedge(t.hedge) || t.type === "hedge_hold";
    return t.action === "SELL" && t.type === "running" && !isHedgeEffective;
  }).length;
  const sellRunningHedge = filteredTradeData.filter(t => {
    const isHedgeEffective = parseHedge(t.hedge) || t.type === "hedge_hold";
    return t.action === "SELL" && (t.type === "running" || t.type === "hedge_hold") && isHedgeEffective;
  }).length;
  const sellRunningCloseD = filteredTradeData.filter(t => t.action === "SELL" && t.type === "close" ).length;
  const sellRunningCloseH = filteredTradeData.filter(t => t.action === "SELL" && t.type === "hedge_close").length;
  const sellRunningClose = sellRunningCloseD + sellRunningCloseH;





  const sellTotal = filteredTradeData.filter(t => t.action === "SELL").length;

  const hedgePlusRunning = filteredTradeData
  .filter(trade => {
    const hedgeValue = trade.hedge || trade.Hedge || trade.hedge_bool || trade.Hedge_bool;
    const hedge11Value = trade.hedge_1_1_bool || trade.Hedge_1_1_bool || trade.hedge_1_1 || trade.Hedge_1_1;
    const plValue = trade.pl_after_comm || trade.Pl_after_comm;
    
    const isHedge = parseHedge(hedgeValue);
    const isHedge11 = parseBoolean(hedge11Value);
    return plValue > 0 && isHedge && isHedge11 && (trade.type === "running" || trade.type === "hedge_hold");
  })
  .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm || trade.Pl_after_comm) || 0), 0);
  const hedgeMinusRunning = filteredTradeData
    .filter(trade => {
      const hedgeValue = trade.hedge || trade.Hedge || trade.hedge_bool || trade.Hedge_bool;
      const hedge11Value = trade.hedge_1_1_bool || trade.Hedge_1_1_bool || trade.hedge_1_1 || trade.Hedge_1_1;
      const plValue = trade.pl_after_comm || trade.Pl_after_comm;
      
      const isHedge = parseHedge(hedgeValue);
      const isHedge11 = parseBoolean(hedge11Value);
      return plValue < 0 && isHedge && isHedge11 && (trade.type === "running" || trade.type === "hedge_hold");
    })
    .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm || trade.Pl_after_comm) || 0), 0);   
  const hedgeRunningProfit = filteredTradeData
      .filter(trade => {
        const hedgeValue = trade.hedge || trade.Hedge || trade.hedge_bool || trade.Hedge_bool;
        const hedge11Value = trade.hedge_1_1_bool || trade.Hedge_1_1_bool || trade.hedge_1_1 || trade.Hedge_1_1;
        const typeValue = trade.type || trade.Type || "";
        
        const isHedge = parseHedge(hedgeValue);
        const isHedge11 = parseBoolean(hedge11Value);
        
        // Use same logic as count - not closed trades
        const isNotClosed = !typeValue.toLowerCase().includes("close") && 
                           !typeValue.toLowerCase().includes("assign");
        
        return isHedge && isHedge11 && isNotClosed;
      })
      .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm || trade.Pl_after_comm) || 0), 0);

  const hedgeActiveRunningPlus = filteredTradeData
  .filter(trade => {
    const isHedgeEffective = parseHedge(trade.hedge) || trade.type === "hedge_hold";
    const isHedge11 = parseBoolean(trade.hedge_1_1_bool);
    return isHedgeEffective && !isHedge11 && trade.pl_after_comm > 0 && (trade.type === "running" || trade.type === "hedge_hold");
  })
  .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0);
  const hedgeActiveRunningMinus = filteredTradeData 
  .filter(trade => {
    const isHedgeEffective = parseHedge(trade.hedge) || trade.type === "hedge_hold";
    const isHedge11 = parseBoolean(trade.hedge_1_1_bool);
    return isHedgeEffective && !isHedge11 && trade.pl_after_comm < 0 && (trade.type === "running" || trade.type === "hedge_hold");
  })
  .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0);
  const hedgeActiveRunningTotal = filteredTradeData
  .filter(trade => {
    const isHedgeEffective = parseHedge(trade.hedge) || trade.type === "hedge_hold";
    const isHedge11 = parseBoolean(trade.hedge_1_1_bool);
    return isHedgeEffective && !isHedge11 && (trade.type === "running" || trade.type === "hedge_hold");
  })
  .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0);

  const hedgeClosedPlus = filteredTradeData
  .filter(trade => isHedgeClosedTrade(trade) && getTradePl(trade) > 0)
  .reduce((sum, trade) => sum + getTradePl(trade), 0);
  const hedgeClosedMinus = filteredTradeData
  .filter(trade => isHedgeClosedTrade(trade))
  .reduce((sum, trade) => sum + getTradePl(trade), 0);
  const hedgeClosedTotal = hedgeClosedMinus + hedgeClosedPlus;
  const totalClosedTotal = closePlus + hedgeClosedPlus + closeMinus + hedgeClosedMinus;
  
  const minCloseProfitVlaue = filteredTradeData
    .filter(trade => trade.min_close === "Min_close"  &&  trade.type === "close" && trade.pl_after_comm > 0)
    .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0).toFixed(2)
  
  const minCloseLossVlaue = filteredTradeData
    .filter(trade => trade.min_close === "Min_close"  &&  trade.type === "close" && trade.pl_after_comm < 0)
    .reduce((sum, trade) => sum + (parseFloat(trade.pl_after_comm) || 0), 0).toFixed(2)

   // console.log("🔍 Filtered Trade Data:", filteredTradeData);  


  // 🔹 Format dates for comparison
  // const today = new Date().toISOString().split("T")[0];
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  // const yesterdayDate = yesterday.toISOString().split("T")[0];

  setMetrics(prevMetrics => ({
    ...prevMetrics,
Total_Closed_Stats: (
          <>
{/* className={`relative px-[3px] text-yellow-300 font-semibold font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }} */}

              <span title="Closed Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>Total Closed Trades &nbsp;</span>
              <span title="Closed Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇&nbsp;</span>
             
             &nbsp;
               <span title="Closed Count" className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {filteredTradeData.filter(trade => trade.type === "close" || trade.type === "hedge_close").length}
              </span>
             
              <div style={{ height: '14px' }} />
              <span title="Closed Profit (Hedge + Direct) " className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {(closePlus + hedgeClosedPlus).toFixed(2)}
              </span>
              &nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>+ </span>&nbsp;
              <span title="Closed Loss (Hedge + Direct)" className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {(closeMinus  +  hedgeClosedMinus).toFixed(2)}
              </span>
              &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=</span>&nbsp;&nbsp;
              <span
                className={`${totalClosedTotal >= 0 ? "text-green-300" : "text-red-400"} text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}
                title="Closed Total (Hedge + Direct)"
              >
                {totalClosedTotal.toFixed(2)}
              </span>
              </>),
Direct_Closed_Stats: (
          <>

               <span title="Closed Count (Only Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>Direct Closed Trades&nbsp;</span>
              <span title="Closed Count (Only Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇&nbsp;</span>
                &nbsp;
             
              <span title="Closed Count" className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {filteredTradeData.filter(trade => isDirectClosedTrade(trade)).length}
              </span>
             
              <div style={{ height: '14px' }} />

              <span title="Closed Profit (Only Direct) " className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {(closePlus).toFixed(2)}
              </span>
              &nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>+ </span>&nbsp;
              <span title="Closed Loss (Only Direct)" className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {(closeMinus).toFixed(2)}
              </span>
              &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=</span>&nbsp;&nbsp;
              <span
                className={`${(closePlus + closeMinus ) >= 0 ? "text-green-300" : "text-red-400"} text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}
                title="Closed Total (Only Direct)"
              >
                {(closePlus + closeMinus ).toFixed(2)}
              </span>
              </>),
Hedge_Closed_Stats: (
            <span>

               <span title="Closed trades in loss (Binance and Delta)" className={`relative px-[3px] text-yellow-300 font-semibold font-semibold`} style={{ fontSize: `${26 + (fontSizeLevel - 8) * 5}px` }}>Hedge Closed  &nbsp;</span>
              <span title="Total Trades Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇&nbsp;</span>
            &nbsp;
             
              <span
                className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}
                title="Closed Hedge Count"
              >
                {filteredTradeData.filter(trade => isHedgeClosedTrade(trade)).length}
              </span>
             
              <div style={{ height: '14px' }} />
              <span className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} title="Closed Hedge Profit +">{hedgeClosedPlus.toFixed(2)}</span>
              &nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>+ </span>&nbsp;
              <span className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} title="Closed Hedge Profit -">{hedgeClosedMinus.toFixed(2)}</span>
              &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=</span>&nbsp;&nbsp;
              <span className={`${hedgeClosedTotal >= 0 ? "text-green-300" : "text-red-400"} text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} title="Closed Hedge Profit Total">{hedgeClosedTotal.toFixed(2)}</span>
            </span>
          ),
Total_Running_Stats: (
          <>


             <span title="Running Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>Total Running Trades&nbsp;</span>
             <span title="Running Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇</span>
             &nbsp;
           
            <span title="Running Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {filteredTradeData.filter(trade => {
                const isHedge11 = parseBoolean(trade.hedge_1_1_bool);
                return (trade.type === "running" || trade.type === "hedge_hold") && !isHedge11;
              }).length}
              </span>
              
           
           <div style={{ height: '14px' }} />
              &nbsp;
              <span title="Running Profit (Hedge + Direct)" className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {(runningPlus+hedgeActiveRunningPlus).toFixed(2)}
              </span>
              &nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>+ </span>&nbsp;
              <span title="Running Loss (Hedge + Direct)" className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {(runningMinus + hedgeActiveRunningMinus).toFixed(2)}
              </span>
              &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=</span>&nbsp;&nbsp;
              <span
                className={`${(runningProfit + hedgeActiveRunningTotal) >= 0 ? "text-green-300" : "text-red-400"} text-[30px]`}style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}
                title="Running Total (Hedge + Direct)"
              >
                {((runningProfit + hedgeActiveRunningTotal)).toFixed(2)}
              </span>
               </>),
 Direct_Running_Stats: (
          <>
            
            
             <span title="Running Count (only Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>Direct Running Trades&nbsp;</span>
             <span title="Running Count (only Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇</span>
            &nbsp;
            <span title="Running Count (only Direct)" className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {filteredTradeData.filter(trade => {
                  const isHedgeEffective = parseHedge(trade.hedge) || trade.type === "hedge_hold";
                  return trade.type === "running" && !isHedgeEffective;
                }).length}
              </span>
              
           <div style={{ height: '14px' }} />
              &nbsp;
              <span title="Running Profit (only Direct)" className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {runningPlus.toFixed(2)}
              </span>
              &nbsp;<span style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>+ </span>&nbsp;
              <span title="Running Loss (only Direct)" className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {runningMinus.toFixed(2)}
              </span>
              &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=</span>&nbsp;&nbsp;
              <span
                className={`${runningProfit >= 0 ? "text-green-300" : "text-red-400"} text-[30px]`}style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}
                title="Running Total (only Direct)"
              >
                {runningProfit.toFixed(2)}
              </span>
               </>),
 Hedge_Running_Stats: (
            <>

              <span title="Total Trades Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${26 + (fontSizeLevel - 8) * 5}px` }}>Hedge Running&nbsp;</span>
              <span title="Total Trades Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇&nbsp;</span>
              &nbsp;
              
              <span
                className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}
                title="Running Hedge Count"
              >
                {filteredTradeData.filter(trade => {
                  const isHedgeEffective = parseHedge(trade.hedge) || trade.type === "hedge_hold";
                  const isHedge11 = parseBoolean(trade.hedge_1_1_bool);
                  return !isHedge11 && isHedgeEffective && (trade.type === "running" || trade.type === "hedge_hold");
                }).length}
              </span>

              <div style={{ height: '14px' }} />
              <span className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} title="Running Hedge in Profit">{hedgeActiveRunningPlus.toFixed(2)}</span>
              &nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>+ </span>&nbsp;
              <span className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} title="Running Hedge in Loss ">{hedgeActiveRunningMinus.toFixed(2)}</span>
              &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=</span>&nbsp;&nbsp;
              <span className={`${hedgeActiveRunningTotal >= 0 ? "text-green-300" : "text-red-400"} text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} title="Running Hedge Total">{hedgeActiveRunningTotal.toFixed(2)}</span>
              </>
          ),


Total_Stats: (
          <>
               

              
              <span title="Total Trades Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>All Total Trades&nbsp;</span>
              <span title="Total Trades Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇&nbsp;</span>
             &nbsp;
              <span title="Total Trades Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {filteredTradeData.length}
              </span>
              <div style={{ height: '14px' }} />
              <span title="Total Profit (Hedge + Direct) " className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {(runningPlus + hedgeActiveRunningPlus + hedgePlusRunning + hedgeClosedPlus + closePlus ).toFixed(2)}
              </span>
              &nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>+ </span>&nbsp;
              <span title="Total Loss (Hedge + Direct)" className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>
                {(runningMinus + hedgeClosedMinus + hedgeMinusRunning + closeMinus + hedgeActiveRunningMinus).toFixed(2)}
              </span>
              &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=</span>&nbsp;&nbsp;
              <span
                className={`${((runningPlus + hedgeActiveRunningPlus + hedgeClosedPlus + hedgePlusRunning + closePlus )+((runningMinus + hedgeClosedMinus + hedgeMinusRunning + closeMinus + hedgeActiveRunningMinus))).toFixed(2) >= 0 ? "text-green-300" : "text-red-400"} text-[35px]`}style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}
                title="Total (Hedge + Direct)"
              >
                {((runningPlus + hedgeActiveRunningPlus + hedgeClosedPlus + hedgePlusRunning + closePlus )+((runningMinus + hedgeClosedMinus + hedgeMinusRunning + closeMinus + hedgeActiveRunningMinus))).toFixed(2)}
              </span>
            </>
          ),
 Buy_Sell_Stats: (
            <>
              <div style={{ height: '6px' }} />

              <span className={`relative px-[3px] text-yellow-300 font-semibold`} style={{ fontSize: `${28 + (fontSizeLevel - 8) * 5}px` }}>Buy</span>
              <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80`} style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}> Direct-</span>
              <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{buyRunningDirect}</span>
              <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80`} style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>, Hedge-</span>
              <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{buyRunningHedge}</span>
                <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80`} style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>, Close-</span>
              <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{buyRunningClose}</span>
              &nbsp;&nbsp;<span style={{ fontSize: `${20 + (fontSizeLevel - 8) * 5}px` }}>out of</span>&nbsp;
              <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{buyTotal}</span>
              <div style={{ height: '10px' }} />
              <span className={`relative px-[3px] text-yellow-300 font-semibold`} style={{ fontSize: `${28 + (fontSizeLevel - 8) * 5}px` }}>Sell</span>
              <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80 `} style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}> Direct-</span>
              <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{sellRunningDirect}</span>
              <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80 `} style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>, Hedge-</span>
               <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{sellRunningHedge}</span>
                <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80`} style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>, Close-</span>
              <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{sellRunningClose}</span>
              &nbsp;&nbsp;<span style={{ fontSize: `${20 + (fontSizeLevel - 8) * 5}px` }}>out of</span>&nbsp;
              <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{sellTotal}</span>
              <br />
            </>
          ),
  Hedge_on_Hold: (
            <>

              
              <span title="Total Trades Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-200 font-semibold  font-semibold`} style={{ fontSize: `${26 + (fontSizeLevel - 8) * 5}px` }}>Hedge on hold  1-1 &nbsp;</span>
              <span title="Total Trades Count (Hedge + Direct)" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇&nbsp;</span>
              &nbsp;
              <span
                className={`relative px-[3px] text-yellow-300 font-semibold  font-semibold`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}
                title="Hedge 1-1 Count"
              >
                {(() => {
                  const hedgeOnHoldTrades = filteredTradeData.filter(trade => {
                    // Debug: check various possible field names for hedge
                    const hedgeValue = trade.hedge || trade.Hedge || trade.hedge_bool || trade.Hedge_bool || trade.hedgebool || trade.HedgeBool;
                    const hedge11Value = trade.hedge_1_1_bool || trade.Hedge_1_1_bool || trade.hedge_1_1 || trade.Hedge_1_1 || trade.hedge11bool || trade.Hedge11Bool;
                    
                    const isHedge = parseHedge(hedgeValue);
                    const isHedge11 = parseBoolean(hedge11Value);
                    const typeValue = trade.type || trade.Type || "";
                    
                    // Check for running trades - be more flexible with type matching
                    const isRunning = typeValue === "running" || 
                                     typeValue === "Running" || 
                                     typeValue === "hedge_hold" ||
                                     typeValue.toLowerCase().includes("running") ||
                                     (!typeValue || typeValue === ""); // Include trades with no type as potentially running
                    
                    // Debug logging (only for first few trades to avoid spam)
                    if (filteredTradeData.indexOf(trade) < 3) {
                      console.log("🔍 Hedge Debug - Trade:", trade.unique_id, {
                        hedgeValue,
                        hedge11Value,
                        isHedge,
                        isHedge11,
                        isRunning,
                        typeValue,
                        originalType: trade.type,
                        originalTypeCapital: trade.Type
                      });
                    }
                    
                    // For hedge on hold, we want trades that are hedge=true, hedge_1_1=true
                    // and are NOT closed (so running or no type specified)
                    const isNotClosed = !typeValue.toLowerCase().includes("close") && 
                                       !typeValue.toLowerCase().includes("assign");
                    
                    return isHedge && isHedge11 && isNotClosed;
                  });
                  
                  console.log("🔍 Hedge on Hold Count:", hedgeOnHoldTrades.length);
                  return hedgeOnHoldTrades.length;
                })()}
              </span>
              <div style={{ height: '14px' }} />
              <span className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} title="Hedge 1-1 Profit">{hedgePlusRunning.toFixed(2)}</span>
              &nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>+ </span>&nbsp;
              <span className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} title="Hedge 1-1 Loss">{hedgeMinusRunning.toFixed(2)}</span>
              &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=</span>&nbsp;&nbsp;
              <span className={`${hedgeRunningProfit >= 0 ? "text-green-300" : "text-red-400"} text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}title="Hedge 1-1 Total">{hedgeRunningProfit.toFixed(2)}</span>
              </>
          ),

// Closed_Count_Stats: (
//             <>
//             <span title="Closed Trades Count" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>Closed Trades Count&nbsp;</span>
//               <span title="Closed Trade Count" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇&nbsp;</span>
//                             <div style={{ height: '14px' }} />

//               <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80 font-semibold`} style={{ fontSize: `${19 + (fontSizeLevel - 8) * 5}px` }}>After&nbsp;&nbsp;&nbsp;PJ -&nbsp;</span><span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }} >{filteredTradeData.filter(trade => trade.Profit_journey === true && trade.Type === "close").length}</span>
           
//               <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80 font-semibold`} style={{ fontSize: `${19 + (fontSizeLevel - 8) * 5}px` }}>, &nbsp;&nbsp;&nbsp;Profit -</span> <span className={`relative px-[3px] text-green-300 `} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{filteredTradeData.filter(trade => trade.Pl_after_comm > 0 && trade.Type === "close").length}</span>

//               <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80 font-semibold`} style={{ fontSize: `${19 + (fontSizeLevel - 8) * 5}px` }}>,&nbsp;&nbsp;&nbsp; Loss -</span> <span className="text-[30px] text-red-400" style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{filteredTradeData.filter(trade => trade.Pl_after_comm < 0 && trade.Type === "close").length}</span>
              
//             </>
//           ),

// Journey_Stats_Running: (
//             <>
//             <span title="Journey Detail" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>Journey Stats&nbsp;</span>
//               <span title="Journey Detail" className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}>👇&nbsp;</span>
//                             <div style={{ height: '14px' }} />

//               <span className="text-[20px] font-semibold opacity-70 text-center" style={{ fontSize: `${20 + (fontSizeLevel - 8) * 5}px` }}>PJ -&nbsp;</span>
//               <span className={`text-green-300 text-[30px]text-center`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{filteredTradeData.filter(trade => trade.Profit_journey === true && trade.Pl_after_comm > 0 && trade.Type === "running").length}</span>
//               <span className="text-[20px] font-semibold opacity-70 text-center" style={{ fontSize: `${20 + (fontSizeLevel - 8) * 5}px` }}>  &nbsp;&nbsp;&nbsp;CJ -&nbsp;</span>
//               <span className="text-yellow-300 text-[30px] text-center" style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{filteredTradeData.filter(trade => trade.Commision_journey === true && trade.Pl_after_comm > 0 && trade.Type === "running" && trade.Profit_journey === false).length}</span>
//               <span className="text-[20px] font-semibold opacity-70 text-center"  style={{ fontSize: `${20 + (fontSizeLevel - 8) * 5}px` }}> &nbsp;&nbsp;BC- &nbsp;</span>
//               <span className={`text-red-400 text-[30px] text-center`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{filteredTradeData.filter(trade => trade.Pl_after_comm < 0 && trade.Type === "running").length}</span>
//             </>
//           ),
// Client_Stats: (
//             <>
//              <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-80 font-semibold`} style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}> Clients&nbsp;&nbsp; : &nbsp;&nbsp;</span>
//               <span className="text-[30px]" style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{machines.filter(machine => machine.Active).length}</span>
//               &nbsp;<span className="text-[30px]"  style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}> &nbsp; out of </span>&nbsp;
//               <span className="text-[30px]" style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{machines.length}</span>
//             </>
//           ),
// Min_Close_Profit: (
//             <>
//              <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}> Min Close Profit&nbsp;&nbsp;:&nbsp;&nbsp;</span>
//               <span className={`text-green-300 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{filteredTradeData.filter(trade => trade.Min_close === "Min_close" && trade.Type === "close" && trade.Pl_after_comm > 0).length}</span>
//               &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=&nbsp;&nbsp;$&nbsp;&nbsp;</span>
//               <span className={`${minCloseProfitVlaue >= 0 ? "text-green-300" : "text-red-400"} text-[35px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{minCloseProfitVlaue}</span>
//             </>
//           ),
// Min_Close_Loss: (
//             <>
//              <span className={`relative px-[3px] text-yellow-300 font-semibold opacity-70 font-semibold`} style={{ fontSize: `${24 + (fontSizeLevel - 8) * 5}px` }}> Min Close Loss&nbsp;&nbsp;:&nbsp;&nbsp;</span>
//               <span className={`text-red-400 text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{filteredTradeData.filter(trade => trade.Min_close === "Min_close" && trade.Type === "close" && trade.Pl_after_comm < 0).length}</span>
//               &nbsp;&nbsp;<span style={{ fontSize: `${25 + (fontSizeLevel - 8) * 5}px` }}>=&nbsp;&nbsp;$&nbsp;&nbsp;</span>
//               <span className={`${minCloseLossVlaue >= 0 ? "text-green-300" : "text-red-400"} text-[30px]`} style={{ fontSize: `${30 + (fontSizeLevel - 8) * 5}px` }}>{minCloseLossVlaue}</span>
//             </>
//           ),
  }));
// Update dependency array to refresh on filteredTradeData, selectedBox, fontSizeLevel
}, [filteredTradeData, selectedBox, fontSizeLevel]);

useEffect(() => {
  const savedMachines = localStorage.getItem("selectedMachines");
  if (savedMachines) {
    try {
      setSelectedMachines(JSON.parse(savedMachines));
    } catch (_) {}
  }
}, []);

useEffect(() => {
  if (Object.keys(selectedSignals).length === 0) return;
  const allSelected = Object.values(selectedSignals).every((val) => val === true);
  setSignalToggleAll(!allSelected);
}, [selectedSignals]);
// Optimized toggle handlers
const toggleMachine = useCallback((machineId) => {
  setSelectedMachines(prev => {
    const key = toMachineKey(machineId);
    const updated = { ...prev, [key]: !prev[key] };
    localStorage.setItem("selectedMachines", JSON.stringify(updated));
    return updated;
  });
}, [toMachineKey]);




useEffect(() => {
  if (signalRadioMode) {
    const selected = Object.keys(selectedSignals).find((key) => selectedSignals[key]);
    if (selected) {
      const updated = {};
      Object.keys(selectedSignals).forEach((key) => {
        updated[key] = key === selected;
      });
      setSelectedSignals(updated);
      localStorage.setItem("selectedSignals", JSON.stringify(updated));
    }
  }
}, [signalRadioMode]);   

useEffect(() => {
  if (intervalRadioMode) {
    const selected = Object.keys(selectedIntervals).find(key => selectedIntervals[key]);
    if (selected) {
      const updated = {};
      Object.keys(selectedIntervals).forEach((key) => {
        updated[key] = key === selected;
      });
      setSelectedIntervals(updated);
      localStorage.setItem("selectedIntervals", JSON.stringify(updated));
    }
  }
}, [intervalRadioMode]);                         

  const [darkMode, setDarkMode] = useState(() => {
    const saved = localStorage.getItem('theme');
    if (saved) return saved === 'dark';
    // Default: match system
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    if (darkMode) {
      document.documentElement.classList.add('dark');
      localStorage.setItem('theme', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      localStorage.setItem('theme', 'light');
    }
  }, [darkMode]);

  // Helper: parse value from server (JSONB can return object or string)
  const parseSetting = useCallback((v) => {
    if (v == null) return undefined;
    if (typeof v === "string") {
      try {
        const parsed = JSON.parse(v);
        return parsed;
      } catch {
        return v;
      }
    }
    return v;
  }, []);

  const DEFAULT_INTERVALS = useMemo(() => ({ "1m": true, "3m": true, "5m": true, "15m": true, "30m": true, "1h": true, "2h": true, "4h": true }), []);
  const DEFAULT_LIVE_FILTER = useMemo(() => ({ true: true, false: true }), []);
  const DEFAULT_CHART = useMemo(() => ({ layout: 3, showRSI: true, showVolume: true }), []);
  const DEFAULT_SOUND = useMemo(() => ({
    enabled: false,
    volume: 0.7,
    mode: "tts",
    announceActions: { BUY: true, SELL: true },
    announceSignals: {},
    audioUrls: { BUY: "", SELL: "" },
    newTradeWindowHours: 4,
    visualNotify: true,
    browserNotify: false,
  }), []);

  // Persist all settings to localStorage only
  const syncToServerAndLocal = useCallback((key, value) => {
    try {
      if (key === "theme") localStorage.setItem("theme", value);
      else if (key === "soundSettings") localStorage.setItem("soundSettings", typeof value === "string" ? value : JSON.stringify(value));
      else localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
    } catch (_) {}
  }, []);

  useEffect(() => {
    settingsAppliedOnceRef.current = true;
  }, []);

  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("theme", darkMode ? "dark" : "light");
  }, [darkMode, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("layoutOption", layoutOption);
  }, [layoutOption, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("fontSizeLevel", fontSizeLevel);
  }, [fontSizeLevel, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("liveFilter", liveFilter);
  }, [liveFilter, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("liveRadioMode", liveRadioMode ? "true" : "false");
  }, [liveRadioMode, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("filterVisible", filterVisible ? "true" : "false");
  }, [filterVisible, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("machineRadioMode", machineRadioMode);
  }, [machineRadioMode, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("machineToggleAll", machineToggleAll);
  }, [machineToggleAll, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("selectedSignals", selectedSignals);
  }, [selectedSignals, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("selectedMachines", selectedMachines);
  }, [selectedMachines, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("selectedIntervals", selectedIntervals);
  }, [selectedIntervals, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("selectedActions", selectedActions);
  }, [selectedActions, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("chartSettings", chartSettings);
  }, [chartSettings, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    syncToServerAndLocal("soundSettings", soundSettings);
  }, [soundSettings, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    if (fromDate) syncToServerAndLocal("fromDate", fromDate.toISOString());
  }, [fromDate, syncToServerAndLocal]);
  useEffect(() => {
    if (!settingsAppliedOnceRef.current) return;
    if (toDate) syncToServerAndLocal("toDate", toDate.toISOString());
  }, [toDate, syncToServerAndLocal]);

  // Sync dark mode with localStorage changes (e.g., from reports or another tab)
  useEffect(() => {
    const handleStorage = (e) => {
      if (e.key === 'theme') {
        setDarkMode(e.newValue === 'dark');
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  const [trades, setTrades] = useState([]);

  useEffect(() => {
    const fetchTrades = async () => {
      if (isGitHubPagesOrigin() && !getApiBaseUrl()) return;
      const res = await apiFetch("/api/trades");
      const data = await res.json();
      
      setTrades(data.trades || []);
    };
    fetchTrades();
  }, []);

  const doLogout = useCallback(async () => {
    await logoutApi();
    setLoggedIn(false);
    setUser(null);
    setShowSessionWarning(false);
    setShowStayLoggedInPrompt(false);
    setShowLogoutPopup(false);
  }, []);

  const triggerLogout = useCallback(() => {
    if (logoutTimerEnabled) {
      setShowLogoutPopup(true);
      setLogoutCountdown(LOGOUT_TIMER_SECONDS);
      setSessionMenuOpen(false);
    } else {
      doLogout();
    }
  }, [logoutTimerEnabled, doLogout]);

  const authContextValue = useMemo(() => ({
    user,
    logout: doLogout,
    triggerLogout,
  }), [user, doLogout, triggerLogout]);

  const handleStayLoggedIn = useCallback(async () => {
    const ok = await extendSession();
    if (ok) {
      loggedInAtRef.current = Date.now();
      setShowStayLoggedInPrompt(false);
    } else {
      setLoggedIn(false);
      setShowStayLoggedInPrompt(false);
    }
  }, []);

  const formatCountdown = useCallback((sec) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  }, []);

  // Logout countdown: when popup is open, tick every second
  useEffect(() => {
    if (!showLogoutPopup) return;
    const t = setInterval(() => {
      setLogoutCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(t);
  }, [showLogoutPopup]);

  // Auto-logout when countdown reaches 0
  useEffect(() => {
    if (showLogoutPopup && logoutCountdown === 0) doLogout();
  }, [showLogoutPopup, logoutCountdown, doLogout]);

  // Persist logout timer setting
  useEffect(() => {
    try {
      localStorage.setItem(LOGOUT_TIMER_STORAGE_KEY, logoutTimerEnabled ? "true" : "false");
    } catch (_) {}
  }, [logoutTimerEnabled]);

  // Close session menu on outside click
  useEffect(() => {
    const close = (e) => {
      if (sessionMenuRef.current && !sessionMenuRef.current.contains(e.target)) setSessionMenuOpen(false);
    };
    if (sessionMenuOpen) {
      document.addEventListener("click", close);
      return () => document.removeEventListener("click", close);
    }
  }, [sessionMenuOpen]);

  if (authChecking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#0f0f0f]">
        <div className="text-gray-400">Checking session…</div>
      </div>
    );
  }
  if (!isLoggedIn) {
    return <LoginPage onLogin={() => setLoggedIn(true)} />;
  }

  return (
      <AuthContext.Provider value={authContextValue}>
      <div className="flex flex-col min-h-screen">
        {newTradeToasts.length > 0 && (
          <div
            className="fixed top-14 right-3 z-[200] flex flex-col gap-2 max-w-sm w-full sm:w-96 pointer-events-none"
            aria-live="polite"
          >
            {newTradeToasts.map((toast) => (
              <div
                key={toast.id}
                className="pointer-events-auto flex items-start gap-3 rounded-xl border border-emerald-400/60 bg-emerald-950/95 text-white shadow-lg px-4 py-3 animate-pulse"
                role="status"
              >
                <span className="text-xl shrink-0" aria-hidden>
                  🔔
                </span>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-sm">
                    New trade · {toast.pair}{" "}
                    <span className={toast.action === "SELL" ? "text-red-300" : "text-emerald-300"}>{toast.action}</span>
                  </p>
                  {toast.signal ? (
                    <p className="text-xs text-emerald-100/90 truncate">Signal: {toast.signal}</p>
                  ) : null}
                  <div className="flex gap-2 mt-2">
                    <button
                      type="button"
                      className="text-xs font-semibold px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500"
                      onClick={() => openNewTradeFromToast(toast)}
                    >
                      View
                    </button>
                    <button
                      type="button"
                      className="text-xs px-2 py-1 rounded bg-white/10 hover:bg-white/20"
                      onClick={() => dismissNewTradeToast(toast.id)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        <header className="flex-shrink-0 h-12 flex items-center justify-end gap-2 px-4 border-b border-gray-200 dark:border-gray-700 shadow-sm bg-[#f5f6fa] dark:bg-black ">
          <button
            onClick={() => setIsSoundOpen(true)}
            className="px-2 py-1 rounded-full bg-white/80 dark:bg-gray-800/80 shadow hover:scale-105 transition-all text-sm font-semibold"
            title="Sound & New trades settings"
          >
            🔊 Sound
          </button>
          <button
            onClick={() => {
              setDarkMode((dm) => {
                const next = !dm;
                try { localStorage.setItem("theme", next ? "dark" : "light"); } catch (_) {}
                return next;
              });
            }}
            className="p-1.5 rounded-full bg-white/80 dark:bg-gray-800/80 shadow hover:scale-110 transition-all"
            title={darkMode ? "Switch to Light Mode" : "Switch to Dark Mode"}
            style={{ fontSize: 22 }}
          >
            {darkMode ? "🌞" : "🌙"}
          </button>
          <div className="relative" ref={sessionMenuRef}>
            <button
              type="button"
              onClick={() => setSessionMenuOpen((o) => !o)}
              className="px-3 py-1.5 rounded-full bg-white/80 dark:bg-gray-800/80 shadow hover:scale-105 transition-all text-sm font-semibold text-gray-700 dark:text-gray-200"
              title="Session & Logout"
            >
              Logout
            </button>
            {sessionMenuOpen && (
              <div className="absolute right-0 top-full mt-1 z-50 w-56 rounded-xl border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-900 shadow-xl py-2 px-3">
                <label className="flex items-center justify-between gap-2 py-2 px-2 cursor-pointer text-sm text-gray-700 dark:text-gray-200">
                  <span>Auto logout (15 min)</span>
                  <input
                    type="checkbox"
                    checked={logoutTimerEnabled}
                    onChange={(e) => setLogoutTimerEnabled(e.target.checked)}
                    className="rounded"
                  />
                </label>
                <button
                  type="button"
                  onClick={triggerLogout}
                  className="w-full mt-1 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-semibold"
                >
                  Log out
                </button>
              </div>
            )}
          </div>
        </header>
        <main className="flex-1 min-h-0 flex flex-col overflow-auto">
      {showLogoutPopup && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60" role="dialog" aria-modal="true" aria-labelledby="logout-popup-title">
          <div className="bg-white dark:bg-[#222] rounded-xl p-6 max-w-sm w-full shadow-xl border border-gray-200 dark:border-gray-700 mx-4">
            <h2 id="logout-popup-title" className="text-lg font-semibold text-gray-900 dark:text-white mb-2">Log out</h2>
            <p className="text-gray-600 dark:text-gray-300 text-sm mb-2">You will be logged out automatically in</p>
            <p className="text-2xl font-mono font-bold text-gray-900 dark:text-white mb-4">{formatCountdown(logoutCountdown)}</p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowLogoutPopup(false)}
                className="flex-1 py-2 rounded-lg bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={doLogout}
                className="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white font-semibold"
              >
                Log out now
              </button>
            </div>
          </div>
        </div>
      )}
      {showStayLoggedInPrompt && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60" role="dialog" aria-modal="true" aria-labelledby="stay-logged-in-title">
          <div className="bg-white dark:bg-[#222] rounded-xl p-6 max-w-sm w-full shadow-xl border border-gray-200 dark:border-gray-700 mx-4">
            <h2 id="stay-logged-in-title" className="text-lg font-semibold text-gray-900 dark:text-white mb-2">Stay logged in?</h2>
            <p className="text-gray-600 dark:text-gray-300 text-sm mb-4">You have been logged in for a while. Do you want to stay logged in?</p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={async () => { setShowStayLoggedInPrompt(false); await doLogout(); }}
                className="flex-1 py-2 rounded-lg bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 font-semibold"
              >
                Log out
              </button>
              <button
                type="button"
                onClick={handleStayLoggedIn}
                className="flex-1 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold"
              >
                Stay logged in
              </button>
            </div>
          </div>
        </div>
      )}
      {showSessionWarning && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60" role="dialog" aria-modal="true" aria-labelledby="session-warning-title">
          <div className="bg-white dark:bg-[#222] rounded-xl p-6 max-w-sm w-full shadow-xl border border-gray-200 dark:border-gray-700 mx-4">
            <h2 id="session-warning-title" className="text-lg font-semibold text-gray-900 dark:text-white mb-2">Session expired</h2>
            <p className="text-gray-600 dark:text-gray-300 text-sm mb-4">Please sign in again.</p>
            <button
              type="button"
              onClick={() => { setLoggedIn(false); setShowSessionWarning(false); }}
              className="w-full py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold"
            >
              OK
            </button>
          </div>
        </div>
      )}
      {toolbarPasswordPrompt && (
        <div className="fixed inset-0 z-[105] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-labelledby="toolbar-password-title">
          <div className="bg-white dark:bg-[#222] rounded-xl p-6 max-w-sm w-full shadow-xl border border-gray-200 dark:border-gray-700">
            <h2 id="toolbar-password-title" className="text-lg font-semibold text-gray-900 dark:text-white mb-2">
              {toolbarPasswordPrompt.title}
            </h2>
            <p className="text-sm text-gray-600 dark:text-gray-300 mb-4">
              {toolbarPasswordPrompt.description}
            </p>
            <input
              type="password"
              value={toolbarPassword}
              onChange={(e) => setToolbarPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleToolbarPasswordConfirm();
                }
              }}
              autoComplete="current-password"
              placeholder="Password"
              className="w-full border-2 rounded-lg px-3 py-2 mb-2 bg-white dark:bg-[#333] text-[#222] dark:text-gray-200 border-gray-300 dark:border-gray-600"
            />
            {toolbarPasswordError && (
              <div className="text-sm text-red-600 dark:text-red-400 mb-3">{toolbarPasswordError}</div>
            )}
            <div className="flex gap-3">
              <button
                type="button"
                onClick={closeToolbarPasswordPrompt}
                disabled={toolbarPasswordSubmitting}
                className="flex-1 py-2 rounded-lg bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 font-semibold disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleToolbarPasswordConfirm}
                disabled={toolbarPasswordSubmitting}
                className="flex-1 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold disabled:opacity-50"
              >
                {toolbarPasswordSubmitting ? "Saving..." : "Confirm"}
              </button>
            </div>
          </div>
        </div>
      )}
      {setAllStopFlow && (
        <div
          className="fixed inset-0 z-[110] flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="set-all-stop-title"
        >
          <div className="bg-white dark:bg-[#1a1a1a] rounded-xl shadow-xl border border-gray-200 dark:border-gray-700 max-w-lg w-full max-h-[85vh] flex flex-col">
            <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex justify-between items-center gap-2">
              <h2 id="set-all-stop-title" className="text-lg font-semibold text-gray-900 dark:text-white">
                Set stop — {setAllStopFlow.title}
              </h2>
              <button
                type="button"
                className="text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 text-sm font-medium"
                onClick={() => setSetAllStopFlow(null)}
              >
                Close
              </button>
            </div>
            <div className="p-4 overflow-y-auto flex-1 text-sm text-gray-700 dark:text-gray-300 space-y-3">
              {setAllStopFlow.step === "loading" && (
                <p className="flex items-center gap-2">
                  <span className="inline-block w-4 h-4 border-2 border-teal-500 border-t-transparent rounded-full animate-spin" />
                  Loading open positions from Binance…
                </p>
              )}
              {setAllStopFlow.step === "error" && (
                <div className="rounded-lg bg-red-500/10 border border-red-500/30 p-3 text-red-800 dark:text-red-200">
                  {setAllStopFlow.previewError || "Something went wrong."}
                </div>
              )}
              {setAllStopFlow.step === "confirm" && (
                <>
                  <p className="font-medium text-gray-900 dark:text-white">
                    Are you sure you want to update the stop price for all open positions on this side?
                  </p>
                  <p>
                    Pairs to process:{" "}
                    <strong>{setAllStopFlow.count ?? setAllStopFlow.pairs?.length ?? 0}</strong> (single-leg only; hedge
                    symbols are skipped).
                  </p>
                  <p className="text-amber-700 dark:text-amber-300">
                    Estimated time: ~
                    {Math.max(1, (setAllStopFlow.pairs?.length || 0) * SET_ALL_STOP_SEC_PER_PAIR)}s (~
                    {SET_ALL_STOP_SEC_PER_PAIR}s per pair including Binance limits).
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Rules: Heikin Ashi <code className="bg-gray-200/50 dark:bg-gray-700 px-1 rounded">iloc[-2]</code> on the interval selected for each
                    pair below. If no STOP_MARKET on exchange, stop = ha_low (LONG) or ha_high (SHORT). Otherwise set only when HA confirms existing stop.
                  </p>
                  <div className="space-y-2 pt-2">
                    <p className="text-xs font-medium text-gray-600 dark:text-gray-400">Global HA interval (applies to all pairs)</p>
                    <div className="flex flex-wrap gap-2">
                      {HA_STOP_INTERVALS.map((opt) => (
                        <label
                          key={opt}
                          className={`flex items-center gap-2 px-3 py-1 rounded-lg border ${
                            setAllStopFlow.interval === opt
                              ? "bg-teal-600/90 border-teal-700/60 text-white"
                              : "bg-white dark:bg-[#222] border-gray-200 dark:border-gray-700 text-gray-800 dark:text-gray-200"
                          }`}
                        >
                          <input
                            type="radio"
                            name="globalHaStopInterval"
                            value={opt}
                            checked={setAllStopFlow.interval === opt}
                            onChange={() =>
                              setSetAllStopFlow((f) =>
                                f
                                  ? {
                                      ...f,
                                      interval: opt,
                                      pairs: (f.pairs || []).map((pp) => ({ ...pp, interval: opt })),
                                    }
                                  : f
                              )
                            }
                          />
                          <span className="text-xs font-mono">{opt}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-2 pt-2">
                    <p className="text-xs font-medium text-gray-600 dark:text-gray-400">Interval per pair</p>
                  </div>
                  {(setAllStopFlow.pairs || []).length > 0 ? (
                    <ul className="overflow-y-auto rounded border border-gray-200 dark:border-gray-600 divide-y divide-gray-200 dark:divide-gray-600 text-xs font-mono">
                      {setAllStopFlow.pairs.map((p, idx) => (
                        <li key={`${p.symbol}-${p.position_side}-${idx}`} className="px-2 py-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate">
                              {p.symbol} · {p.position_side} · {p.interval || setAllStopFlow.interval || "15m"}
                            </span>
                            <select
                              className="bg-white dark:bg-[#111] border border-gray-200 dark:border-gray-700 text-xs rounded px-2 py-1"
                              value={p.interval || setAllStopFlow.interval || "15m"}
                              onChange={(e) =>
                                setSetAllStopFlow((f) =>
                                  f
                                    ? {
                                        ...f,
                                        pairs: (f.pairs || []).map((pp, i) => (i === idx ? { ...pp, interval: e.target.value } : pp)),
                                      }
                                    : f
                                )
                              }
                            >
                              {HA_STOP_INTERVALS.map((opt) => (
                                <option key={opt} value={opt}>
                                  {opt}
                                </option>
                              ))}
                            </select>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-gray-500">No positions match this side (or all are hedge pairs).</p>
                  )}
                  <div className="flex gap-2 pt-2">
                    <button
                      type="button"
                      className="flex-1 py-2 rounded-lg bg-gray-200 dark:bg-gray-700 text-gray-900 dark:text-white font-medium"
                      onClick={() => setSetAllStopFlow(null)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={(setAllStopFlow.pairs || []).length === 0}
                      className="flex-1 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 disabled:opacity-50 text-white font-medium"
                      onClick={() =>
                        setSetAllStopFlow((f) => (f ? { ...f, step: "password" } : f))
                      }
                    >
                      Continue
                    </button>
                  </div>
                </>
              )}
              {setAllStopFlow.step === "password" && (
                <form
                  className="space-y-3"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const pairs = setAllStopFlow.pairs || [];
                    const pw = (setAllStopFlow.password || "").trim();
                    if (!pw) return;
                    setSetAllStopFlow((f) => (f ? { ...f, step: "running", logs: [], currentIndex: 0 } : f));
                    const logs = [];
                    for (let i = 0; i < pairs.length; i++) {
                      const p = pairs[i];
                      setSetAllStopFlow((f) =>
                        f
                          ? {
                              ...f,
                              currentIndex: i,
                              logs: [...logs],
                            }
                          : f
                      );
                      try {
                        const res = await apiFetch("/api/set-all-stop-one", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            symbol: p.symbol,
                            position_side: p.position_side,
                            password: pw,
                            interval: p.interval || setAllStopFlow.interval || "15m",
                          }),
                        });
                        const data = await res.json().catch(() => ({}));
                        const stopVal =
                          data.stop_price != null && data.stop_price !== ""
                            ? Number(data.stop_price).toFixed(6).replace(/\.?0+$/, "")
                            : "";
                        if (data.skipped) {
                          logs.push(
                            `⏭ ${p.symbol}: skipped — ${data.message || "condition not met"}${data.exchange_stop != null ? ` (exchange stop ${data.exchange_stop})` : ""}`
                          );
                        } else if (res.ok && data.ok) {
                          logs.push(`✓ ${p.symbol}: stop set @ ${stopVal} (${data.reason || "ok"})`);
                        } else {
                          logs.push(`✗ ${p.symbol}: ${data.message || res.statusText || "failed"}`);
                        }
                      } catch (err) {
                        logs.push(`✗ ${p.symbol}: ${err?.message || "network error"}`);
                      }
                      setSetAllStopFlow((f) => (f ? { ...f, logs: [...logs], currentIndex: i + 1 } : f));
                      if (i < pairs.length - 1) {
                        await new Promise((r) => setTimeout(r, 2000));
                      }
                    }
                    setSetAllStopFlow((f) => (f ? { ...f, step: "done", logs: [...logs], password: "" } : f));
                  }}
                >
                  <label className="block text-xs font-medium text-gray-600 dark:text-gray-400">Password</label>
                  <input
                    type="password"
                    autoComplete="current-password"
                    className="mt-1 w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-[#111] text-gray-900 dark:text-white"
                    value={setAllStopFlow.password || ""}
                    onChange={(ev) =>
                      setSetAllStopFlow((f) => (f ? { ...f, password: ev.target.value } : f))
                    }
                  />
                  <div className="flex gap-2 pt-2">
                    <button
                      type="button"
                      className="flex-1 py-2 rounded-lg bg-gray-200 dark:bg-gray-700 font-medium"
                      onClick={() => setSetAllStopFlow((f) => (f ? { ...f, step: "confirm" } : f))}
                    >
                      Back
                    </button>
                    <button
                      type="submit"
                      className="flex-1 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-medium"
                    >
                      Start ({setAllStopFlow.pairs?.length || 0} pairs)
                    </button>
                  </div>
                </form>
              )}
              {(setAllStopFlow.step === "running" || setAllStopFlow.step === "done") && (
                <>
                  <p className="font-medium text-gray-900 dark:text-white">
                    {setAllStopFlow.step === "running" ? "Processing…" : "Finished"}
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {setAllStopFlow.step === "running"
                      ? `Pair ${Math.min((setAllStopFlow.currentIndex || 0) + 1, setAllStopFlow.pairs?.length || 0)} / ${setAllStopFlow.pairs?.length || 0} — ~${Math.max(0, ((setAllStopFlow.pairs?.length || 0) - (setAllStopFlow.currentIndex || 0)) * SET_ALL_STOP_SEC_PER_PAIR)}s remaining (estimate)`
                      : `Processed ${setAllStopFlow.pairs?.length || 0} pair(s).`}
                  </p>
                  <div className="max-h-48 overflow-y-auto rounded border border-gray-200 dark:border-gray-600 p-2 font-mono text-xs whitespace-pre-wrap bg-gray-50 dark:bg-black/40">
                    {(setAllStopFlow.logs || []).join("\n") || (setAllStopFlow.step === "running" ? "…" : "")}
                  </div>
                  {setAllStopFlow.step === "done" && (
                    <button
                      type="button"
                      className="w-full py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-medium"
                      onClick={() => setSetAllStopFlow(null)}
                    >
                      Close
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
      <Routes>
        <Route path="/chart-grid" element={<ChartGridPage />} />
        <Route path="/custom-chart-grid" element={<CustomChartGrid trades={filteredTradeData} />} />
        <Route path="/reports" element={<ReportDashboard />} />
        <Route path="/reports/list" element={<ListViewPage />} />
        <Route path="/income-history" element={<BinanceIncomeHistoryPage />} />
        <Route path="/live-trade-view" element={<LiveTradeViewPage />} />
        <Route path="/live-running-trades" element={<LiveRunningTradesPage />} />
        <Route path="/pages/group-view" element={<GroupViewPage />} />
        <Route path="/trades" element={<TradeComparePage />} />
        <Route path="/clients" element={<ClientsPage />} />
        <Route path="/analytics" element={<AnalyticsPage />} />
        <Route path="/analytics/chart" element={<AnalyticsChartPage />} />
        {/* <Route path="/settings" element={<SettingsPage />} /> */}
        <Route path="/*" element={
          <>
            {/* Sticky LAB section at the very top of the app, outside the main flex container */}
            <div className="sticky top-0 z-40 w-full max-w-full border-b border-gray-200 dark:border-gray-700 shadow-sm bg-[#f5f6fa] dark:bg-black px-3 py-2">
              <div className="grid w-full min-w-0 grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 items-start">
              {/* Left: refresh / sync + LAB */}
              <div className="flex items-center gap-4 sm:gap-6 min-w-0 flex-wrap">
                <RefreshControls
                  onRefresh={refreshAllData}
                  storageKey="app_main"
                  initialIntervalSec={120}
                  initialAutoOn={false}
                />
                <button
                  type="button"
                  onClick={handleRefreshBinance}
                  disabled={binanceRefreshing}
                  title="Sync open positions from every client's Binance and/or Delta accounts."
                  className="px-3 py-1.5 rounded-lg text-sm font-bold border border-teal-600 bg-teal-600 hover:bg-teal-700 text-white disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {binanceRefreshing ? "Syncing…" : "Refresh exchanges"}
                </button>
                {exchangeSyncNotice ? (
                  <span className="text-xs text-amber-300 max-w-[18rem] leading-snug font-medium">{exchangeSyncNotice}</span>
                ) : null}
                <div className="flex flex-col gap-1 min-w-[9rem] max-w-[11rem]">
                  {closedCacheProgress && (
                    <div className="text-[10px] text-gray-600 dark:text-gray-400">
                      <div className="flex justify-between gap-1 mb-0.5">
                        <span className="truncate">
                          {closedCacheProgress.message ||
                            (closedCacheProgress.phase === "download"
                              ? `Closed ${closedCacheProgress.downloaded ?? 0}/${closedCacheProgress.total ?? "?"}`
                              : closedCacheProgress.phase)}
                        </span>
                        <span className="shrink-0">{closedCacheProgress.percent ?? 0}%</span>
                      </div>
                      <div className="h-1.5 w-full bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-blue-500 transition-all duration-300"
                          style={{ width: `${Math.min(100, closedCacheProgress.percent ?? 0)}%` }}
                        />
                      </div>
                    </div>
                  )}
                  {!closedCacheProgress && closedCacheStats && (
                    <span className="text-[10px] text-gray-500 dark:text-gray-400 leading-tight">
                      {closedCacheStats.closedCount} closed
                      {closedCacheStats.closedSkipped || closedCacheStats.closedMode === "cache"
                        ? " · cached"
                        : closedCacheStats.closedMode === "incremental"
                          ? " · +new only"
                          : closedCacheStats.fromIndexedDb
                            ? " · IndexedDB"
                            : " · file"}
                      {" · "}
                      {closedCacheStats.runningCount ?? "—"} running
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={handleFlushClosedCache}
                    disabled={!!closedCacheProgress}
                    className="text-[10px] px-2 py-0.5 rounded border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-50"
                    title="Delete server closed-trades JSON file and rebuild from database"
                  >
                    Flush closed file
                  </button>
                </div>
                <h1
                  className="text-3xl md:text-4xl font-extrabold bg-gradient-to-r from-blue-500 via-pink-500 to-yellow-400 bg-clip-text text-transparent drop-shadow-lg tracking-tight flex-shrink-0"
                  style={{
                    WebkitTextStroke: "1px #222",
                    textShadow: "0 4px 24px rgba(0,0,0,0.18)",
                  }}
                >
                  LAB
                  <span className="block w-12 h-0.5 mt-1 rounded-full bg-gradient-to-r from-blue-400 via-pink-400 to-yellow-300" />
                </h1>
              </div>
              {/* Right column: exchange bulk actions pinned top-right */}
              <div className="w-full flex justify-end md:justify-self-end md:col-start-2 md:row-start-1 md:max-w-[min(100%,48rem)]">
                <ExchangeBulkActionsPanel
                  selectedExchanges={selectedExchanges}
                  openToolbarPasswordPrompt={openToolbarPasswordPrompt}
                  onNotice={setExchangeSyncNotice}
                />
              </div>
            </div>
              {false && (
              <div className="flex flex-wrap items-center justify-center gap-2 sm:gap-3 flex-1 min-w-[min(100%,20rem)]">
                  {/* Batch set stop (Binance) — hidden; not used */}
                  <div className="flex flex-wrap items-center gap-3 sm:gap-6 shrink-0 border-l border-gray-300 dark:border-gray-600 pl-3 ml-0 sm:ml-1 max-w-full">
                    <button
                      type="button"
                      onClick={async () => {
                        setSetAllStopFlow({
                          step: "loading",
                          scopeKey: "buy",
                          title: "LONG (Buy)",
                          pairs: [],
                          interval: "15m",
                          password: "",
                          logs: [],
                          currentIndex: 0,
                          previewError: null,
                        });
                        try {
                          const res = await apiFetch(`/api/set-all-stop-preview?scope=${encodeURIComponent("buy")}`);
                          const data = await res.json().catch(() => ({}));
                          if (!res.ok || data.ok === false) {
                            setSetAllStopFlow((f) =>
                              f ? { ...f, step: "error", previewError: data.message || "Preview failed" } : f
                            );
                            return;
                          }
                          setSetAllStopFlow((f) =>
                            f
                              ? {
                                  ...f,
                                  step: "confirm",
                                  pairs: Array.isArray(data.pairs)
                                    ? data.pairs.map((pp) => ({
                                        ...pp,
                                        interval: pp.interval || f.interval || "15m",
                                      }))
                                    : [],
                                  count: typeof data.count === "number" ? data.count : (data.pairs || []).length,
                                  scopeNorm: data.scope || "LONG",
                                }
                              : f
                          );
                        } catch (err) {
                          setSetAllStopFlow((f) =>
                            f ? { ...f, step: "error", previewError: err?.message || "Network error" } : f
                          );
                        }
                      }}
                      className="px-3 sm:px-5 py-1.5 sm:py-2 rounded-lg text-sm sm:text-lg font-semibold bg-emerald-600/90 hover:bg-emerald-600 text-white border border-emerald-700/50 transition-colors whitespace-nowrap"
                      title="Set stop for all single-leg LONG positions (HA iloc[-2], interval selected); skips hedge pairs"
                    >
                      Set stops LONG
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        setSetAllStopFlow({
                          step: "loading",
                          scopeKey: "sell",
                          title: "SHORT (Sell)",
                          pairs: [],
                          interval: "15m",
                          password: "",
                          logs: [],
                          currentIndex: 0,
                          previewError: null,
                        });
                        try {
                          const res = await apiFetch(`/api/set-all-stop-preview?scope=${encodeURIComponent("sell")}`);
                          const data = await res.json().catch(() => ({}));
                          if (!res.ok || data.ok === false) {
                            setSetAllStopFlow((f) =>
                              f ? { ...f, step: "error", previewError: data.message || "Preview failed" } : f
                            );
                            return;
                          }
                          setSetAllStopFlow((f) =>
                            f
                              ? {
                                  ...f,
                                  step: "confirm",
                                  pairs: Array.isArray(data.pairs)
                                    ? data.pairs.map((pp) => ({
                                        ...pp,
                                        interval: pp.interval || f.interval || "15m",
                                      }))
                                    : [],
                                  count: typeof data.count === "number" ? data.count : (data.pairs || []).length,
                                  scopeNorm: data.scope || "SHORT",
                                }
                              : f
                          );
                        } catch (err) {
                          setSetAllStopFlow((f) =>
                            f ? { ...f, step: "error", previewError: err?.message || "Network error" } : f
                          );
                        }
                      }}
                      className="px-3 sm:px-5 py-1.5 sm:py-2 rounded-lg text-sm sm:text-lg font-semibold bg-rose-600/90 hover:bg-rose-600 text-white border border-rose-700/50 transition-colors whitespace-nowrap"
                      title="Set stop for all single-leg SHORT positions (HA iloc[-2], interval selected); skips hedge pairs"
                    >
                      Set stops SHORT
                    </button>
                  </div>
                </div>
              )}
            </div>
            <div className="flex min-w-0 w-full max-w-full">
              {/* Sidebar */}
              <Sidebar isOpen={isSidebarOpen} toggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)} />
              <div className={`flex-1 min-h-screen min-w-0 max-w-full transition-all duration-300 ${isSidebarOpen ? "ml-64" : "ml-20"} overflow-x-auto overflow-y-auto relative bg-[#f5f6fa] dark:bg-black`}>
                {/* Main content area, no extra margin-top — contained to prevent overflow */}
                <div className="px-3 py-2 sm:px-4 w-full max-w-full min-w-0">
                  {corsError && (
                    <div className="mb-4 p-4 rounded-lg bg-red-100 dark:bg-red-900/40 border border-red-400 dark:border-red-600 text-red-900 dark:text-red-100 text-sm">
                      <strong className="block mb-2">❌ CORS Error: Cloud server not allowing GitHub Pages origin</strong>
                      <p className="mb-2">The cloud server (167.104.222.209) is blocking requests from <code className="bg-red-200/60 dark:bg-red-800/60 px-1 rounded">https://loveleet.github.io</code>.</p>
                      <p className="mb-2"><strong>Fix:</strong> Deploy the latest <code className="bg-red-200/60 dark:bg-red-800/60 px-1 rounded">server/server.js</code> to the cloud (it has CORS for GitHub Pages) and restart the Node app.</p>
                      <ol className="list-decimal list-inside space-y-1 mt-2 text-xs">
                        <li>From laptop: <code className="bg-red-200/60 dark:bg-red-800/60 px-1 rounded">export DEPLOY_HOST=root@167.104.222.209 && ./scripts/deploy-to-server.sh</code></li>
                        <li>Or manually: <code className="bg-red-200/60 dark:bg-red-800/60 px-1 rounded">scp server/server.js root@167.104.222.209:/opt/apps/lab-trading-dashboard/server/</code></li>
                        <li>On cloud: <code className="bg-red-200/60 dark:bg-red-800/60 px-1 rounded">sudo systemctl restart lab-trading-dashboard</code></li>
                        <li>Verify: <code className="bg-red-200/60 dark:bg-red-800/60 px-1 rounded">curl -s http://localhost:10000/api/server-info</code> should show <code className="bg-red-200/60 dark:bg-red-800/60 px-1 rounded">hasGitHubPagesOrigin: true</code></li>
                      </ol>
                    </div>
                  )}
                  {localServerDown && (
                    <div className="mb-4 p-4 rounded-lg bg-amber-100 dark:bg-amber-900/40 border border-amber-400 dark:border-amber-600 text-amber-900 dark:text-amber-100 text-sm">
                      <strong className="block mb-2">Local server not running</strong>
                      <p className="mb-2">The app is trying to use the local API at <code className="bg-amber-200/60 dark:bg-amber-800/60 px-1 rounded">localhost:10000</code> (via Vite proxy), but the connection was refused. Start the Node server in <code className="bg-amber-200/60 dark:bg-amber-800/60 px-1 rounded">lab-trading-dashboard/server</code> or use cloud data.</p>
                      <button
                        type="button"
                        onClick={() => {
                          setLocalhostUseCloudFallback(true);
                          setLocalServerDown(false);
                          setApiUnreachable(false);
                          refreshAllData();
                        }}
                        className="mt-2 px-3 py-1.5 rounded bg-amber-600 hover:bg-amber-700 text-white text-sm font-medium"
                      >
                        Use cloud data
                      </button>
                    </div>
                  )}
                  {apiUnreachable && !corsError && !localServerDown && (
                    <div className="mb-4 p-4 rounded-lg bg-amber-100 dark:bg-amber-900/40 border border-amber-400 dark:border-amber-600 text-amber-900 dark:text-amber-100 text-sm">
                      <strong className="block mb-2">API unreachable</strong>
                      <p className="mb-2">The backend at the current API URL could not be reached. Check that the server is running and that <code className="bg-amber-200/60 dark:bg-amber-800/60 px-1 rounded">API_BASE_URL</code> is set to your cloud URL (e.g. <code className="bg-amber-200/60 dark:bg-amber-800/60 px-1 rounded">http://167.104.222.209:10000</code>).</p>
                      <p className="text-xs">Hard-refresh (Ctrl+Shift+R) after fixing the URL or restarting the server.</p>
                    </div>
                  )}
                  {isGitHubPagesOrigin() && !apiBaseForBanner && !apiUnreachable && (
                    <div className="mb-4 p-4 rounded-lg bg-blue-100 dark:bg-blue-900/40 border border-blue-400 dark:border-blue-600 text-blue-900 dark:text-blue-100 text-sm">
                      <strong className="block mb-2">API not configured for GitHub Pages</strong>
                      <p className="mb-2">To load data here, set your backend URL (cloud IP or domain) and redeploy:</p>
                      <ol className="list-decimal list-inside space-y-1 mt-2 text-xs">
                        <li>Add secret <a href="https://github.com/Loveleet/lab_live/settings/secrets/actions" target="_blank" rel="noopener noreferrer" className="underline font-medium">Settings → Secrets → Actions</a> → <code className="bg-blue-200/60 dark:bg-blue-800/60 px-1 rounded">API_BASE_URL</code> = your backend URL (e.g. <code className="bg-blue-200/60 dark:bg-blue-800/60 px-1 rounded">http://167.104.222.209:10000</code>, no trailing slash).</li>
                        <li><a href="https://github.com/Loveleet/lab_live/actions/workflows/deploy-frontend-pages.yml" target="_blank" rel="noopener noreferrer" className="underline font-medium">Run &quot;Deploy frontend to GitHub Pages&quot;</a>, then hard-refresh this page.</li>
                      </ol>
                    </div>
                  )}
                  {demoDataHint && (
                    <div className="mb-4 p-4 rounded-lg bg-orange-100 dark:bg-orange-900/40 border border-orange-400 dark:border-orange-600 text-orange-900 dark:text-orange-100 text-sm">
                      <strong className="block mb-2">Get real data on this cloud site</strong>
                      <p className="mb-2">{demoDataHint}</p>
                      <ol className="list-decimal list-inside space-y-1 mt-2 text-xs">
                        <li>On this server edit env: <code className="bg-orange-200/60 dark:bg-orange-800/60 px-1 rounded">sudo nano /etc/lab-trading-dashboard.env</code></li>
                        <li>Add <code className="bg-orange-200/60 dark:bg-orange-800/60 px-1 rounded">DATABASE_URL=&apos;postgres://user:pass@host:5432/dbname&apos;</code> (your Postgres URL) or set DB_HOST, DB_USER, DB_PASSWORD, DB_NAME</li>
                        <li>Restart: <code className="bg-orange-200/60 dark:bg-orange-800/60 px-1 rounded">sudo systemctl restart lab-trading-dashboard</code> → wait ~30s and refresh</li>
                      </ol>
                    </div>
                  )}
                  {Array.isArray(tradeData) && tradeData.length === 0 && !demoDataHint && !(isGitHubPagesOrigin() && !apiBaseForBanner) && (
                    <div className="mb-4 p-3 rounded-lg bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-200 text-sm">
                      <strong>No trade records in database.</strong> Table <code className="bg-amber-200/50 dark:bg-amber-800/50 px-1 rounded">alltraderecords</code> is empty. Machines and pairstatus are loading from the same DB. To see trades, add data or copy the database (see docs or <code className="bg-amber-200/50 dark:bg-amber-800/50 px-1 rounded">/api/debug</code> for counts).
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={seedLoading}
                          onClick={async () => {
                            setSeedError(null);
                            setSeedLoading(true);
                            try {
                              const res = await apiFetch("/api/seed-demo", { method: "POST" });
                              const json = await res.json().catch(() => ({}));
                              if (!res.ok) {
                                setSeedError(json.error || "Seed failed");
                                return;
                              }
                              if (json.inserted > 0) await refreshAllData();
                              else setSeedError(json.message || "No rows inserted");
                            } catch (e) {
                              setSeedError(e.message || "Request failed");
                            } finally {
                              setSeedLoading(false);
                            }
                          }}
                          className="px-3 py-1.5 rounded bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-amber-950 font-medium text-sm"
                        >
                          {seedLoading ? "Loading…" : "Load demo data"}
                        </button>
                        {seedError && <span className="text-red-700 dark:text-red-300 text-xs">{seedError}</span>}
                      </div>
                    </div>
                  )}
                  <div className="flex justify-end mb-2">
                    <button
                      onClick={() => setFilterVisible((v) => !v)}
                      className="text-xs px-3 py-1 rounded-full bg-gray-200 dark:bg-gray-800 border border-gray-300 dark:border-gray-700 hover:bg-gray-300 dark:hover:bg-gray-700 shadow"
                    >
                      {filterVisible ? "Hide Filters" : "Show Filters"}
                    </button>
                  </div>
                  {filterVisible && (
                    <div className="w-full mb-5">
                    <TradeFilterPanel
                      selectedSignals={selectedSignals}
                      setSelectedSignals={setSelectedSignals}
                      selectedMachines={selectedMachines}
                      setSelectedMachines={setSelectedMachines}
                      selectedIntervals={selectedIntervals}
                      setSelectedIntervals={setSelectedIntervals}
                      selectedActions={selectedActions}
                      setSelectedActions={setSelectedActions}
                      fromDate={fromDate}
                      toDate={toDate}
                      setFromDate={setFromDate}
                      setToDate={setToDate}
                      viewDay={viewDay}
                      onViewDayBack={() => shiftViewDay(-1)}
                      onViewDayForward={() => shiftViewDay(1)}
                      onViewDaySet={applyViewDay}
                      onViewDayOff={clearViewDay}
                      onManualDateRangeChange={onManualDateRangeChange}
                      dayViewActive={dayViewActive}
                      setViewDay={setViewDay}
                      includeMinClose={includeMinClose}
                      setIncludeMinClose={setIncludeMinClose}
                      signalRadioMode={signalRadioMode}
                      setSignalRadioMode={setSignalRadioMode}
                      machineRadioMode={machineRadioMode}
                      setMachineRadioMode={setMachineRadioMode}
                      intervalRadioMode={intervalRadioMode}
                      setIntervalRadioMode={setIntervalRadioMode}
                      actionRadioMode={actionRadioMode}
                      setActionRadioMode={setActionRadioMode}
                      liveFilter={liveFilter}
                      setLiveFilter={setLiveFilter}
                      liveRadioMode={liveRadioMode}
                      setLiveRadioMode={setLiveRadioMode}
                      selectedExchanges={selectedExchanges}
                      setSelectedExchanges={setSelectedExchanges}
                      selectedClients={selectedClients}
                      setSelectedClients={setSelectedClients}
                      clientsForFilter={clientsForFilter}
                      signalToggleAll={signalToggleAll}
                      setSignalToggleAll={setSignalToggleAll}
                      machineToggleAll={machineToggleAll}
                      setMachineToggleAll={setMachineToggleAll}
                      machines={machines}
                      dateKey={dateKey}
                      setDateKey={setDateKey}
                      assignedCount={getFilteredForTitle["Assigned_New"]?.length || 0}
                      onClearOrphanOrders={handleClearOrphanOrders}
                      clearOrphanOrdersBusy={clearOrphanOrdersBusy}
                    />
                    </div>
                  )}
        {/* Toolbar — grouped segments for clear separation */}
        <div className="w-full mb-4 rounded-xl border-2 border-slate-600/70 bg-gradient-to-r from-slate-950 via-slate-900/95 to-slate-950 p-3 sm:p-4 shadow-lg">
          <div className="flex flex-nowrap items-stretch gap-3 w-full">
            <ToolbarSegment label="Layout" tone="cyan">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const newOption = Math.max(1, layoutOption - 1);
                    setLayoutOption(newOption);
                    try { localStorage.setItem("layoutOption", String(newOption)); } catch (_) {}
                  }}
                  className="h-8 w-8 flex items-center justify-center rounded-md bg-cyan-950/60 hover:bg-cyan-900/50 text-cyan-200 text-sm border border-cyan-700/50"
                  aria-label="Decrease columns"
                >
                  −
                </button>
                <span className="text-base font-semibold text-cyan-100 min-w-[1.5rem] text-center tabular-nums" aria-live="polite">
                  {layoutOption}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const newOption = Math.min(14, layoutOption + 1);
                    setLayoutOption(newOption);
                    try { localStorage.setItem("layoutOption", String(newOption)); } catch (_) {}
                  }}
                  className="h-8 w-8 flex items-center justify-center rounded-md bg-cyan-950/60 hover:bg-cyan-900/50 text-cyan-200 text-sm border border-cyan-700/50"
                  aria-label="Increase columns"
                >
                  +
                </button>
              </div>
            </ToolbarSegment>

            <ToolbarSegment label="Font" tone="green">
              <div className="flex items-center gap-2">
                <button
                  onClick={() =>
                    setFontSizeLevel((prev) => {
                      const newLevel = Math.max(1, prev - 1);
                      try { localStorage.setItem("fontSizeLevel", String(newLevel)); } catch (_) {}
                      return newLevel;
                    })
                  }
                  className="h-8 w-8 flex items-center justify-center rounded-md bg-green-950/60 hover:bg-green-900/50 text-green-200 text-sm border border-green-700/50"
                  aria-label="Decrease font size"
                >
                  −
                </button>
                <span className="text-base font-semibold text-green-100 min-w-[1.5rem] text-center tabular-nums">
                  {fontSizeLevel}
                </span>
                <button
                  onClick={() =>
                    setFontSizeLevel((prev) => {
                      const newLevel = Math.min(30, prev + 1);
                      try { localStorage.setItem("fontSizeLevel", String(newLevel)); } catch (_) {}
                      return newLevel;
                    })
                  }
                  className="h-8 w-8 flex items-center justify-center rounded-md bg-green-950/60 hover:bg-green-900/50 text-green-200 text-sm border border-green-700/50"
                  aria-label="Increase font size"
                >
                  +
                </button>
              </div>
            </ToolbarSegment>

            <ToolbarSegment label="Pairs" tone="sky" className="min-w-[16rem]">
              <ExchangeFilterToggle
                compact
                nightMode
                mode={pairExchangeMode}
                onChange={setPairExchangeMode}
                pairCount={deltaPairCount}
                loading={deltaPairsLoading}
              />
            </ToolbarSegment>

            <ToolbarSegment label="Auto Position" tone="rose" className="min-w-[18rem]">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-4 w-full">
                <FlagToggle
                  label="Buy"
                  variant="buy"
                  on={!!autoExecuteMode?.buyActive}
                  disabled={autoExecuteMode == null}
                  onClick={() =>
                    openToolbarPasswordPrompt(
                      toggleAutoExecuteBuy,
                      `${autoExecuteMode?.buyActive ? "Disable" : "Enable"} Auto Position BUY`,
                      "This controls whether BUY trades are allowed to auto-execute on Binance."
                    )
                  }
                  title="Allow BUY orders to auto-execute on Binance"
                />
                <FlagToggle
                  label="Sell"
                  variant="sell"
                  on={!!autoExecuteMode?.sellActive}
                  disabled={autoExecuteMode == null}
                  onClick={() =>
                    openToolbarPasswordPrompt(
                      toggleAutoExecuteSell,
                      `${autoExecuteMode?.sellActive ? "Disable" : "Enable"} Auto Position SELL`,
                      "This controls whether SELL trades are allowed to auto-execute on Binance."
                    )
                  }
                  title="Allow SELL orders to auto-execute on Binance"
                />
                </div>
                <span className="text-[12px] font-medium text-rose-200/80 leading-snug max-w-[20rem]">
                  Auto Position lets the bot place BUY or SELL orders on Binance automatically for the enabled side.
                </span>
              </div>
            </ToolbarSegment>

            <ToolbarSegment label="Manage Position" tone="purple" className="min-w-[22rem]">
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <FlagToggle
                    label="Buy"
                    variant="buy"
                    on={!!manageAutoPositionSides?.buyActive}
                    disabled={manageAutoPositionSides == null}
                    onClick={() =>
                      openToolbarPasswordPrompt(
                        toggleManagePositionBuy,
                        "Update Manage Position BUY Scope",
                        "Choose whether the future manage-position scope should include BUY trades."
                      )
                    }
                    title="Scope: BUY side"
                  />
                  <FlagToggle
                    label="Sell"
                    variant="sell"
                    on={!!manageAutoPositionSides?.sellActive}
                    disabled={manageAutoPositionSides == null}
                    onClick={() =>
                      openToolbarPasswordPrompt(
                        toggleManagePositionSell,
                        "Update Manage Position SELL Scope",
                        "Choose whether the future manage-position scope should include SELL trades."
                      )
                    }
                    title="Scope: SELL side"
                  />
                  <FlagToggle
                    label="Manage"
                    variant="buy"
                    on={!!manageAutoPosition}
                    disabled={manageAutoPositionSides == null}
                    onClick={() =>
                      openToolbarPasswordPrompt(
                        toggleManagePositionEnabled,
                        `${manageAutoPosition ? "Disable" : "Enable"} Manage Position`,
                        "This only saves the manage-position flag in the database right now."
                      )
                    }
                    title="Turn manage auto position on or off"
                  />
                </div>
                <span className="text-[12px] font-medium text-red-400 leading-snug max-w-[20rem]">
                  Currently this is not working. The bot does not use this switch yet.
                </span>
              </div>
            </ToolbarSegment>

            <ToolbarSegment
              label="EMA Trend"
              labelExtra={<EmaUpdatedAgo emaTrends={emaTrends} />}
              tone="violet"
              grow
              className="min-w-[20rem] overflow-hidden"
            >
              {emaTrends ? (
                <EmaTrendGrid emaTrends={emaTrends} compact />
              ) : (
                <span className="text-xs text-slate-500">Loading EMA trend…</span>
              )}
            </ToolbarSegment>

            <ToolbarSegment label="Assigned new" tone="amber" className="min-w-[6rem] shrink-0">
              <button
                type="button"
                className="flex items-center gap-3 w-full justify-center rounded-md border border-amber-500/50 bg-amber-950/50 px-3 py-1.5 hover:bg-amber-900/40 transition-colors"
                title="Click to view Assigned Trades"
                onClick={() => {
                  setSelectedBox((prev) => {
                    const next = prev === "Assigned_New" ? null : "Assigned_New";
                    if (next) {
                      setActiveSubReport("assign");
                      setTimeout(() => {
                        const section = document.getElementById("tableViewSection");
                        if (section) section.scrollIntoView({ behavior: "smooth" });
                      }, 0);
                    }
                    return next;
                  });
                }}
              >
                <span className="text-2xl font-bold tabular-nums text-amber-300 leading-none">
                  {filteredTradeData.filter((trade) => trade.type === "assign" || trade.type === "back_close").length}
                </span>
              </button>
            </ToolbarSegment>
          </div>
        </div>

                  {/* ✅ Dashboard Cards */}
                  {metrics && (
                    <div
                      className="grid gap-4 w-full py-3"
                      style={{
                        gridTemplateColumns: `repeat(${Math.min(14, Math.max(1, Number(layoutOption) || 3))}, minmax(0, 1fr))`,
                        transition: 'all 0.3s ease-in-out',
                      }}
                    >
                      {Object.entries(metrics).map(([title, value]) => {
                        const normalizedKey = title.trim().replace(/\s+/g, "_");
                        const showSticker = normalizedKey === "Direct_Running_Stats";
                        const mostRecent = showSticker ? (newDirectRunning || [])
                          .map(t =>
                            t.fetcher_trade_time ||
                            t.Fetcher_Trade_time ||
                            t.fetch_time ||
                            t.candel_time ||
                            t.candle_time ||
                            t.timestamp ||
                            t.created_at
                          )
                          .filter(Boolean)
                          .sort((a, b) => new Date(b) - new Date(a))[0] : null;
                        const lastTs = mostRecent ? (moment.utc(mostRecent).isValid() ? moment.utc(mostRecent).format("HH:mm") + " UTC" : null) : null;
                        const stickerText = showSticker && (newDirectRunning?.length > 0)
                          ? `New: ${newDirectRunning.length}${lastTs ? ` • Last ${lastTs}` : ""}`
                          : null;
                        return (
                          <div key={normalizedKey} className="relative">
                            <DashboardCard
                              title={title}
                              value={value}
                              isSelected={selectedBox === normalizedKey}
                              onClick={() => {
                                const hasData = getFilteredForTitle[normalizedKey];
                                setSelectedBox(prev =>
                                  prev === normalizedKey || !hasData ? null : normalizedKey
                                );
                              }}
                              sticker={showSticker ? stickerText : null}
                              onStickerClick={() => {
                                setSelectedBox("Direct_Running_New");
                                setActiveSubReport("running");
                                setTimeout(() => {
                                  const section = document.getElementById("tableViewSection");
                                  if (section) section.scrollIntoView({ behavior: "smooth" });
                                }, 0);
                              }}
                              filteredTradeData={filteredTradeData}
                              className="bg-white dark:bg-[#181a20] border border-gray-200 dark:border-gray-800"
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {/* ChartGrid Component */}
                  {/* Removed ChartGrid component rendering and its logic */}
                  {/* ✅ Machine Filter with Mode Toggle */}
                  {/* --- Render metrics/cards here as before --- */}
                  {/* ✅ TableView always rendered below dashboard, default to Total Profit if nothing selected */}
                  <div className="mt-6" id="tableViewSection">
                    {selectedBox && (() => {
                      const normalizedKey = selectedBox?.trim().replace(/\s+/g, "_");
                      const data = normalizedKey === "Direct_Running_New" ? newDirectRunning : getFilteredForTitle[normalizedKey];
                      if (data && data.length > 0) {
                        return (
                          <div className="mt-6">
                            <TableView
                              title={selectedBox}
                              tradeData={data}
                              clientData={clientData}
                              logData={logData}
                              activeSubReport={activeSubReport}
                              setActiveSubReport={setActiveSubReport}
                              binanceRefreshNonce={binanceRefreshNonce}
                            />
                          </div>
                        );
                      } else {
                        return (
                          <p className="text-center text-gray-500 mt-4">
                            ⚠️ No relevant data available for {selectedBox.replace(/_/g, " ")} (Found {data?.length || 0} items)
                          </p>
                        );
                      }
                    })()}
                  </div>
                  <div className="my-4">
                    {/* Removed Open Custom Chart Grid (New Tab) button */}
                  </div>
                </div>
              </div>
            </div>
            <SoundSettings
              isOpen={isSoundOpen}
              onClose={() => setIsSoundOpen(false)}
              settings={soundSettings}
              onChange={setSoundSettings}
              availableSignals={availableSignals}
              onTestVisual={() =>
                pushNewTradeToast({
                  pair: "DEMO",
                  action: "BUY",
                  signalfrom: "preview",
                })
              }
            />
          </>
        } />
      </Routes>
        </main>
      </div>
      </AuthContext.Provider>
  );
};

export default App;
