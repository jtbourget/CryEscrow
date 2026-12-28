import { useEffect, useRef, useState } from "react";
import { createDeal, feeBpsFor, PARAMS } from "../engine.js";
import { go, useAction, useStore, usd } from "../ui.jsx";


const PLATFORMS = ["X", "TikTok", "YouTube", "Instagram", "Twitch"];

const INFLUENCER = {
  kind: "influencer",
  title: "",
  platform: "X",
  sellerHandle: "",
  requirements: "",
  mustMention: "",
  disclosure: true,
  stayUpDays: 7,
  amount: 500,
  deadlineDays: 5,
  reviewDays: 3,
  bond: 100,
};

const CUSTOM = {
  ...INFLUENCER,
  kind: "custom",
  platform: "Other",
  disclosure: false,
  stayUpDays: 0,
  mustMention: "",
};

export default function NewDeal() {
  const s = useStore();
  const act = useAction();
  return (
    <DealForm
      balance={s.wallets.buyer}
      feeBps={feeBpsFor()}
      baseFeeBps={PARAMS.feeBps}
      bondSlashBps={PARAMS.bondSlashBps}
      onSubmit={(f) => {
        const id = act(() => createDeal(f), "Deal locked. Send the link to your seller.");
        if (id) go(`/deal/${id}`);
      }}
    />
  );
}

/**
 * Shared deal form. In live mode it also asks for the seller's wallet address and
 * enforces the program's min / max deal size.
 */
export function DealForm({ balance, feeBps, baseFeeBps, bondSlashBps, onSubmit, live = false, minDeal, maxDeal, busy }) {
  const [f, setF] = useState(INFLUENCER);
  const started = useRef(null);
  const [secs, setSecs] = useState(0);

  useEffect(() => {
    const t = setInterval(() => started.current && setSecs(Math.round((Date.now() - started.current) / 1000)), 500);
    return () => clearInterval(t);
  }, []);

  const set = (k) => (e) => {
    if (!started.current) started.current = Date.now();
    const v = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    setF((x) => ({ ...x, [k]: v }));
  };

  const inf = f.kind === "influencer";
  const fee = (Number(f.amount) * feeBps) / 10000;

  const submit = (e) => {
    e.preventDefault();
    const buildSeconds = started.current ? Math.round((Date.now() - started.current) / 1000) : 0;
    onSubmit({ ...f, buildSeconds });
  };

  return (
    <section>
      <div className="wrap">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 24 }}>
          <h2 style={{ margin: 0 }}>New deal link</h2>
          <span className="timer" title="Goal: under a minute">
            ⏱ {secs}s {secs > 0 && secs <= 60 ? "· on pace" : ""}
          </span>
        </div>

        <form className="grid g2" onSubmit={submit} style={{ alignItems: "start" }}>
          <div className="card">
            <div className="field">
              <label>What kind of deal?</label>
              <div className="pills">
                <button type="button" className={`pill ${inf ? "on" : ""}`} onClick={() => setF({ ...INFLUENCER, ...pick(f) })}>
                  Paid post
                </button>
                <button type="button" className={`pill ${!inf ? "on" : ""}`} onClick={() => setF({ ...CUSTOM, ...pick(f) })}>
                  Other work
                </button>
              </div>
              {inf && <p className="hint">Paid posts are checked automatically: on time, stays up, has #ad.</p>}
            </div>

            <div className="field">
              <label htmlFor="title">Deal name</label>
              <input id="title" required value={f.title} onChange={set("title")}
                placeholder={inf ? "Launch thread for our mint" : "Logo + banner pack"} />
            </div>

            {inf && (
              <div className="field">
                <label>Platform</label>
                <div className="pills">
                  {PLATFORMS.map((p) => (
                    <button type="button" key={p} className={`pill ${f.platform === p ? "on" : ""}`}
                      onClick={() => setF((x) => ({ ...x, platform: p }))}>
                      {p}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="field">
              <label htmlFor="seller">Seller handle <span className="muted small">(optional)</span></label>
              <input id="seller" value={f.sellerHandle} onChange={set("sellerHandle")} placeholder="@creator" />
              {!live && <p className="hint">Leave blank for an open link: whoever accepts first becomes the seller.</p>}
            </div>
            {live && (
              <div className="field">
                <label htmlFor="seller-addr">Seller wallet <span className="muted small">(optional)</span></label>
                <input id="seller-addr" value={f.sellerAddress || ""} onChange={set("sellerAddress")} placeholder="Seller's Solana address"
                  pattern="^[1-9A-HJ-NP-Za-km-z]{32,44}$" className="mono" />
                <p className="hint">Leave blank for an open link: whoever accepts first becomes the seller.</p>
              </div>
            )}

            <div className="field">
              <label htmlFor="req">Deliverables</label>
              <textarea id="req" required value={f.requirements} onChange={set("requirements")}
                placeholder={inf ? "One post with our video, link in first line, pinned 24h." : "3 logo concepts, 2 revisions, SVG + PNG."} />
            </div>

            {inf && (
              <div className="grid g2" style={{ gap: 14 }}>
                <div className="field">
                  <label htmlFor="mention">Must tag</label>
                  <input id="mention" value={f.mustMention} onChange={set("mustMention")} placeholder="@yourproject" />
                </div>
                <div className="field">
                  <label htmlFor="stay">Stays up (days)</label>
                  <input id="stay" type="number" min="1" max="30" value={f.stayUpDays} onChange={set("stayUpDays")} />
                </div>
              </div>
            )}
            {inf && (
              <label className="check">
                <input type="checkbox" checked={f.disclosure} onChange={set("disclosure")} />
                Require a paid-ad disclosure (#ad / #sponsored)
              </label>
            )}
          </div>

          <div className="grid" style={{ gap: 22 }}>
            <div className="card">
              <div className="field">
                <label htmlFor="amt">Price (USDC)</label>
                <input id="amt" type="number" min={minDeal ?? 1} max={maxDeal} step="0.01" required value={f.amount} onChange={set("amount")} />
                {live && <p className="hint">Between {minDeal} and {maxDeal?.toLocaleString()} USDC during the guarded launch.</p>}
              </div>
              <div className="grid g2" style={{ gap: 14 }}>
                <div className="field">
                  <label htmlFor="dl">Deliver within (days)</label>
                  <input id="dl" type="number" min="1" max="90" value={f.deadlineDays} onChange={set("deadlineDays")} />
                </div>
                <div className="field">
                  <label htmlFor="rw">Review window (days)</label>
                  <input id="rw" type="number" min="1" max="30" value={f.reviewDays} onChange={set("reviewDays")} />
                  {inf && Number(f.stayUpDays) > Number(f.reviewDays) && (
                    <p className="hint">Extended to {f.stayUpDays} days so the post has to stay up.</p>
                  )}
                </div>
              </div>
              <div className="field">
                <label htmlFor="bond">Seller bond (CRY)</label>
                <input id="bond" type="number" min="0" value={f.bond} onChange={set("bond")} />
                <p className="hint">
                  Seller locks this when accepting. If they ghost, {bondSlashBps / 100}% goes to you.
                </p>
              </div>
            </div>

            <div className="card ink">
              <dl className="kv">
                <dt>You lock</dt>
                <dd>{usd(f.amount || 0)}</dd>
                <dt>Fee on release</dt>
                <dd>
                  {usd(fee)} ({feeBps / 100}%){" "}
                  {feeBps === baseFeeBps && <span className="muted small">· stake 1,000 CRY for 1%</span>}
                </dd>
                <dt>Your balance</dt>
                <dd>{usd(balance)}</dd>
              </dl>
              <button className="btn" style={{ marginTop: 20, width: "100%" }} disabled={busy}>
                {busy || `Lock ${usd(f.amount || 0)} & get link`}
              </button>
            </div>
          </div>
        </form>
      </div>
    </section>
  );
}

/** Keep the shared fields when switching deal type. */
function pick(f) {
  const { title, sellerHandle, requirements, amount, deadlineDays, reviewDays, bond } = f;
  return { title, sellerHandle, requirements, amount, deadlineDays, reviewDays, bond };
}
