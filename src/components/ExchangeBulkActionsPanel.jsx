import React, { useCallback, useEffect, useMemo, useState } from "react";
import { apiFetch } from "../config";

const BULK_ACTIONS = [
  { value: "close_all", label: "Close All" },
  { value: "close_profit", label: "Close Profit" },
  { value: "close_loss", label: "Close Loss" },
  { value: "trail_stop", label: "Trail Stop" },
];

const TRAIL_INTERVALS = ["1d", "4h", "1h", "15m", "1m"];
const SIDE_OPTIONS = [
  { value: "BUY", label: "BUY" },
  { value: "SELL", label: "SELL" },
  { value: "BOTH", label: "BOTH" },
];

const TRAIL_STATUS_STORAGE = "trailStopGlobalStatusV1";

const defaultTrailStatus = () => ({
  is_active: false,
  interval: "4h",
  side: "BOTH",
  profit_guard: false,
});

function loadTrailStatusFromStorage() {
  try {
    const raw = localStorage.getItem(TRAIL_STATUS_STORAGE);
    if (!raw) return defaultTrailStatus();
    const p = JSON.parse(raw);
    return { ...defaultTrailStatus(), ...p };
  } catch {
    return defaultTrailStatus();
  }
}

function saveTrailStatusToStorage(status) {
  try {
    localStorage.setItem(TRAIL_STATUS_STORAGE, JSON.stringify(status));
  } catch (_) {}
}

function hasExchangeSelected(selectedExchanges) {
  return Object.entries(selectedExchanges || {}).some(([, on]) => on);
}

function actionLabel(value) {
  return BULK_ACTIONS.find((a) => a.value === value)?.label || value;
}

function trailStatusLabel(status) {
  if (!status?.is_active) return "Trail: off";
  const iv = status.interval || "?";
  const side = status.side || "BOTH";
  const pg = status.profit_guard ? " · profit-only" : "";
  return `Trail: ${iv} · ${side}${pg}`;
}

export default function ExchangeBulkActionsPanel({
  selectedExchanges,
  openToolbarPasswordPrompt,
  onNotice,
}) {
  const [bulkAction, setBulkAction] = useState("trail_stop");
  const [trailInterval, setTrailInterval] = useState("4h");
  const [sideFilter, setSideFilter] = useState("BOTH");
  const [profitGuard, setProfitGuard] = useState(false);
  const [trailStatus, setTrailStatus] = useState(loadTrailStatusFromStorage);
  const [closeFlow, setCloseFlow] = useState(null);
  const [statusLoading, setStatusLoading] = useState(false);

  const isTrail = bulkAction === "trail_stop";

  const syncTrailStatusFromServer = useCallback(async () => {
    setStatusLoading(true);
    try {
      const res = await apiFetch("/api/trail-stop/status");
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data === "object") {
        const next = {
          is_active: !!data.is_active,
          interval: data.interval || trailInterval,
          side: data.side || "BOTH",
          profit_guard: !!data.profit_guard,
        };
        setTrailStatus(next);
        saveTrailStatusToStorage(next);
        if (next.interval) setTrailInterval(next.interval);
        if (next.side) setSideFilter(next.side);
        setProfitGuard(next.profit_guard);
      }
    } catch (_) {
      /* keep localStorage status */
    } finally {
      setStatusLoading(false);
    }
  }, [trailInterval]);

  useEffect(() => {
    syncTrailStatusFromServer();
  }, [syncTrailStatusFromServer]);

  const runDisabled = useMemo(
    () => !hasExchangeSelected(selectedExchanges),
    [selectedExchanges]
  );

  const applyTrailStatus = useCallback((patch) => {
    setTrailStatus((prev) => {
      const next = { ...prev, ...patch };
      saveTrailStatusToStorage(next);
      return next;
    });
  }, []);

  const runTrailEnroll = useCallback(
    async (password) => {
      const body = {
        interval: trailInterval,
        side: sideFilter,
        profit_guard: profitGuard,
        password: (password || "").trim(),
      };
      const res = await apiFetch("/api/trail-stop/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.message || data?.error || res.statusText || "Trail enroll failed");
      }
      const next = {
        is_active: true,
        interval: trailInterval,
        side: sideFilter,
        profit_guard: profitGuard,
      };
      applyTrailStatus(next);
      const imm = data.immediate;
      const extra =
        imm && (imm.updated != null || imm.skipped != null)
          ? ` Immediate: ${imm.updated ?? 0} updated, ${imm.skipped ?? 0} skipped.`
          : "";
      onNotice?.(data.message || `Global trail stop activated (${trailInterval}).${extra}`);
    },
    [trailInterval, sideFilter, profitGuard, applyTrailStatus, onNotice]
  );

  const runTrailDeactivate = useCallback(
    async (password) => {
      const res = await apiFetch("/api/trail-stop/deactivate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: (password || "").trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.message || data?.error || res.statusText || "Deactivate failed");
      }
      applyTrailStatus({ is_active: false });
      onNotice?.(data.message || "Trail stop deactivated.");
    },
    [applyTrailStatus, onNotice]
  );

  const runClosePreviewThenExecute = useCallback(
    async (password) => {
      const previewRes = await apiFetch("/api/exchange-bulk-action/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: bulkAction,
          side: sideFilter,
          password: (password || "").trim(),
        }),
      });
      const preview = await previewRes.json().catch(() => ({}));
      if (!previewRes.ok || preview?.ok === false) {
        throw new Error(preview?.message || preview?.error || "Preview failed");
      }
      const runRes = await apiFetch("/api/exchange-bulk-action/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: bulkAction,
          side: sideFilter,
          password: (password || "").trim(),
        }),
      });
      const runData = await runRes.json().catch(() => ({}));
      if (!runRes.ok || runData?.ok === false) {
        throw new Error(runData?.message || runData?.error || "Bulk close failed");
      }
      setCloseFlow({
        step: "done",
        action: bulkAction,
        side: sideFilter,
        count: runData.count ?? preview.count ?? 0,
        logs: Array.isArray(runData.logs) ? runData.logs : preview.logs || [],
        message: runData.message || preview.message,
      });
      onNotice?.(runData.message || `${actionLabel(bulkAction)} finished.`);
    },
    [bulkAction, sideFilter, onNotice]
  );

  const handleRunClick = useCallback(() => {
    if (runDisabled) {
      onNotice?.("Select at least one exchange (Binance or Delta) in filters.");
      return;
    }
    if (isTrail) {
      openToolbarPasswordPrompt(
        runTrailEnroll,
        "Activate global trail stop",
        `Interval ${trailInterval}, side ${sideFilter}.${
          profitGuard
            ? " Only move stop when the HA level would close in profit (plus tighten rules)."
            : " Trail on HA tighten rules; no profit check."
        } Applies immediately, then Machine 1 on each new candle.`
      );
      return;
    }
    setCloseFlow({
      step: "confirm",
      action: bulkAction,
      side: sideFilter,
    });
  }, [
    runDisabled,
    isTrail,
    bulkAction,
    sideFilter,
    trailInterval,
    profitGuard,
    openToolbarPasswordPrompt,
    runTrailEnroll,
    onNotice,
  ]);

  const handleDeactivateTrail = useCallback(() => {
    openToolbarPasswordPrompt(
      runTrailDeactivate,
      "Deactivate trail stop",
      "Stops scheduled trail updates on Machine 1. Exchange stops are not removed."
    );
  }, [openToolbarPasswordPrompt, runTrailDeactivate]);

  const confirmCloseThenPassword = useCallback(() => {
    const act = closeFlow?.action;
    const side = closeFlow?.side;
    setCloseFlow(null);
    openToolbarPasswordPrompt(
      runClosePreviewThenExecute,
      actionLabel(act),
      `Close on exchange only (not database). Side filter: ${side}. Positions are closed one by one.`
    );
  }, [closeFlow, openToolbarPasswordPrompt, runClosePreviewThenExecute]);

  return (
    <>
      <div className="flex flex-wrap items-end gap-2 border-l border-gray-300 dark:border-gray-600 pl-3 ml-1 min-w-0 max-w-full">
        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide">
            Exchange action
          </span>
          <select
            className="text-xs rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-[#111] text-gray-900 dark:text-gray-100 px-2 py-1.5 min-w-[7.5rem]"
            value={bulkAction}
            onChange={(e) => setBulkAction(e.target.value)}
          >
            {BULK_ACTIONS.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </select>
        </div>

        {isTrail && (
          <>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] font-medium text-gray-500 dark:text-gray-400">HA interval</span>
              <select
                className="text-xs rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-[#111] px-2 py-1.5"
                value={trailInterval}
                onChange={(e) => setTrailInterval(e.target.value)}
              >
                {TRAIL_INTERVALS.map((iv) => (
                  <option key={iv} value={iv}>
                    {iv}
                  </option>
                ))}
              </select>
            </div>
            <label className="flex items-center gap-1.5 text-xs text-gray-700 dark:text-gray-300 pb-1 cursor-pointer max-w-[11rem]">
              <input
                type="checkbox"
                checked={profitGuard}
                onChange={(e) => setProfitGuard(e.target.checked)}
                className="rounded"
              />
              <span title="Only update stop if exit at HA level would be net profit after fees">
                Profit-only trail
              </span>
            </label>
          </>
        )}

        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] font-medium text-gray-500 dark:text-gray-400">Side</span>
          <select
            className="text-xs rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-[#111] px-2 py-1.5"
            value={sideFilter}
            onChange={(e) => setSideFilter(e.target.value)}
          >
            {SIDE_OPTIONS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          disabled={runDisabled}
          onClick={handleRunClick}
          className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          title={
            isTrail
              ? "Save global trail config and apply once on exchange (Machine 1 continues on interval)"
              : "Close matching open positions on exchange"
          }
        >
          {isTrail ? "Activate trail" : "Run close"}
        </button>

        {trailStatus.is_active && (
          <button
            type="button"
            onClick={handleDeactivateTrail}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-amber-600 text-amber-700 dark:text-amber-300 hover:bg-amber-500/10"
          >
            Deactivate trail
          </button>
        )}

        <span
          className={`text-[10px] leading-tight max-w-[14rem] ${
            trailStatus.is_active ? "text-emerald-700 dark:text-emerald-300" : "text-gray-500 dark:text-gray-400"
          }`}
          title={statusLoading ? "Refreshing status…" : trailStatusLabel(trailStatus)}
        >
          {statusLoading ? "Trail status…" : trailStatusLabel(trailStatus)}
        </span>
      </div>

      {closeFlow && closeFlow.step === "confirm" && (
        <div
          className="fixed inset-0 z-[108] flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white dark:bg-[#1a1a1a] rounded-xl shadow-xl border border-gray-200 dark:border-gray-700 max-w-md w-full p-4 text-sm">
            <h3 className="font-semibold text-gray-900 dark:text-white mb-2">
              Confirm {actionLabel(closeFlow.action)}
            </h3>
            <p className="text-gray-600 dark:text-gray-300 mb-2">
              Side: <strong>{closeFlow.side}</strong>. Closes run on the exchange only (not database), one position
              at a time.
            </p>
            <p className="text-xs text-amber-700 dark:text-amber-300 mb-4">
              Backend may be in stub mode until Python is connected.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="flex-1 py-2 rounded-lg bg-gray-200 dark:bg-gray-700 font-medium"
                onClick={() => setCloseFlow(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white font-medium"
                onClick={confirmCloseThenPassword}
              >
                Continue
              </button>
            </div>
          </div>
        </div>
      )}

      {closeFlow && closeFlow.step === "done" && (
        <div
          className="fixed inset-0 z-[108] flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white dark:bg-[#1a1a1a] rounded-xl shadow-xl border border-gray-200 dark:border-gray-700 max-w-lg w-full p-4 text-sm max-h-[85vh] flex flex-col">
            <h3 className="font-semibold text-gray-900 dark:text-white mb-2">Bulk close finished</h3>
            <p className="text-gray-600 dark:text-gray-300 mb-2">
              {closeFlow.message || `Processed ~${closeFlow.count ?? 0} leg(s).`}
            </p>
            {(closeFlow.logs || []).length > 0 && (
              <pre className="text-xs font-mono overflow-auto flex-1 rounded border border-gray-200 dark:border-gray-600 p-2 bg-gray-50 dark:bg-[#111] mb-3 whitespace-pre-wrap">
                {closeFlow.logs.join("\n")}
              </pre>
            )}
            <button
              type="button"
              className="w-full py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-medium"
              onClick={() => setCloseFlow(null)}
            >
              Close
            </button>
          </div>
        </div>
      )}
    </>
  );
}