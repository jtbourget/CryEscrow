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

  const social = [
    ["https://t.me/cryescrowonsol", "Cry Escrow on Telegram", "M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z"],
    ["https://x.com/cryescrow", "Cry Escrow on X", "M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"],
  ];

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
          <div className="social">
            {social.map(([href, label, d]) => (
              <a key={href} href={href} aria-label={label} title={label} target="_blank" rel="noopener noreferrer">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>
              </a>
            ))}
          </div>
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
            <a href="https://t.me/cryescrowonsol" target="_blank" rel="noopener noreferrer">Telegram</a>
            {" · "}<a href="https://x.com/cryescrow" target="_blank" rel="noopener noreferrer">X</a>
            {" · "}<a href="#/terms">Terms & risks</a>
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
