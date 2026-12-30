import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { getState, subscribe } from "./engine.js";

export function useStore() {
  return useSyncExternalStore(subscribe, getState);
}

/** Re-render every `ms` so countdowns move. */
export function useTick(ms = 1000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

export const ToastCtx = createContext(() => {});
export const useToast = () => useContext(ToastCtx);

/** Wrap an engine call: show success text or the thrown error. */
export function useAction() {
  const toast = useToast();
  return (fn, ok) => {
    try {
      const out = fn();
      if (ok) toast(ok);
      return out;
    } catch (e) {
      toast(e.message, true);
    }
  };
}

export function Logo({ size = 30 }) {
  return (
    <svg viewBox="0 0 48 60" width={size} height={size * 1.25} aria-hidden="true">
      <g className="tear">
        <path d="M24 2C24 2 4 28 4 39a20 20 0 0 0 40 0C44 28 24 2 24 2z" fill="#0a0a0a" />
        <circle cx="24" cy="38" r="5.5" fill="#1f8fef" />
        <rect x="21.8" y="40" width="4.4" height="10" rx="2.2" fill="#1f8fef" />
      </g>
    </svg>
  );
}

export const usd = (n) =>
  `${Number(n).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })} USDC`;
export const money = (n) =>
  `$${Number(n).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;

export function rel(ms) {
  const abs = Math.abs(ms);
  const d = Math.floor(abs / 86400000);
  const h = Math.floor((abs % 86400000) / 3600000);
  const m = Math.floor((abs % 3600000) / 60000);
  const s = d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
  return ms >= 0 ? `in ${s}` : `${s} ago`;
}

/** A length of time in words: "1 day", "2 days", "12 hours", "30 minutes". */
export function dur(ms) {
  const plural = (n, u) => `${n} ${u}${n === 1 ? "" : "s"}`;
  if (ms >= 86400000 && ms % 86400000 === 0) return plural(ms / 86400000, "day");
  if (ms >= 3600000) return plural(Math.round(ms / 3600000), "hour");
  return plural(Math.max(1, Math.round(ms / 60000)), "minute");
}

export const when = (t) =>
  new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function Badge({ status }) {
  return <span className={`badge ${status}`}>{status}</span>;
}
export const go = (p) => (window.location.hash = p);
