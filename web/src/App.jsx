import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { DAY, HOUR, now, resetDemo, setPersona, timeTravel, loadSamples } from "./engine.js";
import { Logo, ToastCtx, useStore, useTick, when } from "./ui.jsx";
import Landing from "./pages/Landing.jsx";
import NewDeal from "./pages/NewDeal.jsx";
import DealPage from "./pages/DealPage.jsx";
import Deals from "./pages/Deals.jsx";
import Review from "./pages/Review.jsx";
import Terms from "./pages/Terms.jsx";

// The live app pulls in the Solana libraries; load it only when someone opens it.
const Live = lazy(() => import("./live/Live.jsx"));

function useHashRoute() {
  const get = () => window.location.hash.replace(/^#/, "") || "/";
  const [path, setPath] = useState(get);
  useEffect(() => {
    const on = () => {
      setPath(get());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return path;
}



const PERSONAS = [
  ["buyer", "Buyer"],
  ["seller", "Seller"],
  ["reviewer", "Reviewer"],
];

function DemoBar() {
  const s = useStore();
  useTick(30000);
  return (
    <div className="demobar">
      <div className="wrap">
        <span>
          <b>DEMO</b> · simulated chain, no real funds
        </span>
        <span className="seg" role="group" aria-label="Act as">
          {PERSONAS.map(([k, label]) => (
            <button key={k} className={s.persona === k ? "on" : ""} onClick={() => setPersona(k)}>
              {label}
            </button>
          ))}
        </span>
        <span className="mono">🕒 {when(now())}</span>
        <button className="chip" onClick={() => timeTravel(HOUR * 12)}>+12h</button>
        <button className="chip" onClick={() => timeTravel(DAY * 3)}>+3 days</button>
        <span className="spacer" />
        <span className="mono">
          Buyer {s.wallets.buyer.toFixed(0)} · Seller {s.wallets.seller.toFixed(0)} USDC
        </span>
        <button className="chip" onClick={loadSamples}>Load samples</button>
        <button
          className="chip"
          onClick={() => confirm("Reset all demo deals and balances?") && resetDemo()}
        >
          Reset
        </button>
      </div>
    </div>
  );
}

export default function App() {
  const path = useHashRoute();
  const [toast, setToast] = useState(null);
  const timer = useRef();
  const showToast = useCallback((msg, err = false) => {
    setToast({ msg, err });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  const live = path.startsWith("/app");
  let page;
  const deal = path.match(/^\/deal\/(\w+)/);
  if (live) page = <Suspense fallback={<section className="wrap"><p>Loading live app…</p></section>}><Live path={path} /></Suspense>;
  else if (deal) page = <DealPage id={deal[1]} />;
  else if (path === "/terms") page = <Terms />;
  else if (path === "/new") page = <NewDeal />;
  else if (path === "/deals") page = <Deals />;
  else if (path === "/review") page = <Review />;
  else page = <Landing />;

  const nav = live
    ? [
        ["/app/new", "New deal"],
        ["/app/review", "Review"],
        ["/app", "My deals"],
      ]
    : [
        ["/new", "New deal"],
        ["/deals", "My deals"],
        ["/review", "Review"],
        ["/app", "Live app ↗"],
      ];

  return (
    <ToastCtx.Provider value={showToast}>
      <header className="topbar">
        <div className="wrap">
          <a href="#/" className="brand">
            <Logo /> Cry Escrow
          </a>
          <nav className="nav">
            {nav.map(([p, label]) => (
              <a key={p} href={`#${p}`} className={(p === "/app" ? path === p : path.startsWith(p)) ? "on" : ""}>
                {label}
              </a>
            ))}
          </nav>
        </div>
      </header>
      {!live && <DemoBar />}
      <main>{page}</main>
      <footer className="footer">
        <div className="wrap row" style={{ justifyContent: "space-between" }}>
          <span>
            <b>Cry Escrow</b> — Everybody cries when they get ghosted. Lock the deal first.
          </span>
          <span className="muted">
            {live ? "On-chain programs can fail. Only lock what you can afford to lose." : "Demo mode: simulated chain, no real funds."}{" "}
            <a href="#/terms">Terms & risks</a>
            {import.meta.env.VITE_TOS_URL && <> · <a href={import.meta.env.VITE_TOS_URL}>Terms of Service</a></>}
            {import.meta.env.VITE_PRIVACY_URL && <> · <a href={import.meta.env.VITE_PRIVACY_URL}>Privacy</a></>}
            {import.meta.env.VITE_TOS_URL && <> · <a href="/legal/governance.html">Governance</a></>}
          </span>
        </div>
      </footer>
      {toast && <div className={`toast ${toast.err ? "err" : ""}`} role="status">{toast.msg}</div>}
    </ToastCtx.Provider>
  );
}
