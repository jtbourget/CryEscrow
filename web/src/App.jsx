import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { Logo, ToastCtx } from "./ui.jsx";
import Landing from "./pages/Landing.jsx";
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

// Old demo links (#/new, #/deals, #/review) go to the live app.
const LEGACY = { "/new": "/app/new", "/deals": "/app", "/review": "/app/review" };

export default function App() {
  const path = useHashRoute();
  const [toast, setToast] = useState(null);
  const timer = useRef();
  const showToast = useCallback((msg, err = false) => {
    setToast({ msg, err });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => {
    if (LEGACY[path]) window.location.replace(`#${LEGACY[path]}`);
  }, [path]);

  let page;
  if (path.startsWith("/app")) page = <Suspense fallback={<section className="wrap"><p>Loading…</p></section>}><Live path={path} /></Suspense>;
  else if (path === "/terms") page = <Terms />;
  else page = <Landing />;

  const nav = [
    ["/app/new", "New deal"],
    ["/app", "My deals"],
    ["/app/review", "Review"],
    ["/app/nft", "NFTs"],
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
      <main>{page}</main>
      <footer className="footer">
        <div className="wrap row" style={{ justifyContent: "space-between" }}>
          <span>
            <b>Cry Escrow</b> — Everybody cries when they get ghosted. Lock the deal first.
          </span>
          <span className="muted">
            On-chain programs can fail. Only lock what you can afford to lose.{" "}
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
