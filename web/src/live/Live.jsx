import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import * as C from "../chain/escrow.js";
import { CHAIN, CHAIN_ID, DEPLOYMENT, EXPLORER, VERIFIER_URL } from "../chain/config.js";
import { connect, subscribeWallet, switchChain, walletState } from "../chain/wallet.js";
import { DealForm } from "../pages/NewDeal.jsx";
import { Timeline } from "../pages/DealPage.jsx";
import { Badge, go, rel, usd, useToast, when } from "../ui.jsx";

// ------------------------------------------------------------------ hooks

const useWallet = () => useSyncExternalStore(subscribeWallet, walletState);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const ZERO = "0x0000000000000000000000000000000000000000";

const FRIENDLY = {
  NotAllowed: "Your wallet can't do that on this deal.",
  BadState: "The deal has moved on. Refresh and try again.",
  TooEarly: "Too early for that.",
  TooLate: "Too late: that window has closed.",
  AmountOutOfRange: "Amount is outside the allowed deal size.",
  BadParams: "Something in the input isn't valid.",
  EnforcedPause: "New deals are paused right now.",
  ERC20InsufficientBalance: "Not enough tokens in your wallet.",
};

function errText(e) {
  const all = `${e?.message || ""}\n${e?.details || ""}`;
  if (/User rejected|denied/i.test(all)) return "Cancelled in wallet";
  const name = all.match(/Error: (\w+)\(/)?.[1];
  if (name && FRIENDLY[name]) return FRIENDLY[name];
  return (e?.shortMessage || e?.message || String(e)).split("\n")[0];
}

/** Run a transaction with status + error toasts. */
function useTx(after) {
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  const run = useCallback(
    async (fn, ok) => {
      try {
        setBusy("Working…");
        const out = await fn((s) => setBusy(s));
        if (ok) toast(ok);
        await after?.();
        return out;
      } catch (e) {
        console.error(e);
        toast(errText(e), true);
      } finally {
        setBusy(null);
      }
    },
    [toast, after]
  );
  return [run, busy];
}

function useLiveData() {
  const w = useWallet();
  const [params, setParams] = useState(null);
  const [acct, setAcct] = useState(null);
  const refresh = useCallback(async () => {
    if (!DEPLOYMENT) return;
    setParams(await C.getParams());
    if (w.account && w.chainId === CHAIN_ID) setAcct(await C.getAccount(w.account));
    else setAcct(null);
  }, [w.account, w.chainId]);
  useEffect(() => {
    refresh().catch(console.error);
    const t = setInterval(() => refresh().catch(() => {}), 15000);
    return () => clearInterval(t);
  }, [refresh]);
  return { w, params, acct, refresh };
}

const Addr = ({ a }) =>
  EXPLORER ? (
    <a className="mono" href={`${EXPLORER}/address/${a}`} target="_blank" rel="noreferrer">{short(a)}</a>
  ) : (
    <span className="mono">{short(a)}</span>
  );

// ------------------------------------------------------------------ shell

export default function Live({ path }) {
  const data = useLiveData();
  const { w, params, acct } = data;
  const [run, busy] = useTx(data.refresh);

  if (!DEPLOYMENT) {
    return (
      <section>
        <div className="wrap">
          <div className="card">
            <h2>Live mode isn't deployed yet</h2>
            <p>
              No contract is configured for {CHAIN?.name || `chain ${CHAIN_ID}`}. Deploy with{" "}
              <code className="mono">npm run deploy:base-sepolia</code> in <code className="mono">contracts/</code>, then{" "}
              <code className="mono">npm run export-abi</code>. See <b>docs/LAUNCH.md</b>.
            </p>
            <a className="btn" href="#/">Back to the demo</a>
          </div>
        </div>
      </section>
    );
  }

  const wrongChain = w.account && w.chainId !== CHAIN_ID;
  let page;
  const m = path.match(/^\/app\/deal\/(\d+)/);
  if (m) page = <LiveDeal id={Number(m[1])} data={data} />;
  else if (path === "/app/new") page = <LiveNew data={data} />;
  else if (path === "/app/review") page = <LiveReview data={data} />;
  else page = <LiveDeals data={data} />;

  return (
    <>
      <div className="demobar">
        <div className="wrap">
          <span><b style={{ color: "var(--blue)" }}>LIVE</b> · {CHAIN?.name}</span>
          {!w.hasWallet ? (
            <span>Install a browser wallet to continue</span>
          ) : !w.account ? (
            <button className="chip" onClick={() => run(() => connect())}>Connect wallet</button>
          ) : wrongChain ? (
            <button className="chip" onClick={() => run(() => switchChain())}>Switch to {CHAIN.name}</button>
          ) : (
            <span className="mono">{short(w.account)}</span>
          )}
          {acct && (
            <span className="mono">
              {acct.usdc.toLocaleString()} USDC · {acct.cry.toLocaleString()} CRY
            </span>
          )}
          {acct && (acct.usdcOwed > 0 || acct.cryOwed > 0) && (
            <button className="chip" disabled={!!busy} onClick={() => run((s) => C.withdraw(s), "Withdrawn")}>
              Withdraw {acct.usdcOwed > 0 ? `${acct.usdcOwed} USDC` : ""} {acct.cryOwed > 0 ? `${acct.cryOwed} CRY` : ""}
            </button>
          )}
          <span className="spacer" />
          {params?.paused && <b>New deals paused</b>}
          <a className="chip" href="#/">Exit to demo</a>
        </div>
      </div>
      {page}
    </>
  );
}

function NeedWallet() {
  return (
    <div className="card blue">
      Connect a wallet on {CHAIN?.name} (black bar above) to continue.
    </div>
  );
}

// ------------------------------------------------------------------ pages

function LiveNew({ data }) {
  const { params, acct } = data;
  const [run, busy] = useTx(data.refresh);
  if (!acct || !params) return <section><div className="wrap"><NeedWallet /></div></section>;
  return (
    <>
      {params.paused && <div className="wrap" style={{ paddingTop: 30 }}><div className="card blue">New deals are paused by the operators. Existing deals are unaffected.</div></div>}
      <DealForm
        live
        busy={busy}
        balance={acct.usdc}
        feeBps={acct.feeBps}
        baseFeeBps={params.feeBps}
        bondSlashBps={params.bondSlashBps}
        minDeal={params.minDeal}
        maxDeal={params.maxDeal}
        onSubmit={(f) =>
          run(async (s) => {
            const id = await C.createDeal(f, s);
            go(`/app/deal/${id}`);
          }, "Deal locked on-chain. Send the link to your seller.")
        }
      />
    </>
  );
}

function LiveDeals({ data }) {
  const { acct } = data;
  const [deals, setDeals] = useState(null);
  useEffect(() => {
    if (!acct) return;
    Promise.all(acct.deals.slice(0, 30).map((id) => C.getDeal(id))).then(setDeals).catch(console.error);
  }, [acct?.deals.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section>
      <div className="wrap grid" style={{ gap: 26 }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>My deals</h2>
          <div className="row">
            <a className="btn ghost" href="#/app/review">Reviewer desk</a>
            <a className="btn" href="#/app/new">New deal link</a>
          </div>
        </div>
        {!acct ? (
          <NeedWallet />
        ) : (
          <div className="card">
            {!deals ? (
              <p>Loading…</p>
            ) : deals.length === 0 ? (
              <div className="empty">
                <h3>No deals yet</h3>
                <a className="btn" href="#/app/new">Lock your first deal</a>
              </div>
            ) : (
              deals.map((d) => (
                <a className="deal-row" key={d.id} href={`#/app/deal/${d.id}`}>
                  <span>
                    <b className="t">{d.title || `Deal #${d.id}`}</b>
                    <br />
                    <span className="small muted">
                      #{d.id} · {same(d.buyer, data.w.account) ? "you're buying" : "you're selling"} · deadline {when(d.deadline)}
                    </span>
                  </span>
                  <b>{usd(d.amount)}</b>
                  <Badge status={d.status} />
                </a>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function useReport(d) {
  const [report, setReport] = useState(undefined);
  useEffect(() => {
    if (!d?.evidence || !VERIFIER_URL) return setReport(null);
    fetch(`${VERIFIER_URL}/reports/${CHAIN_ID}/${d.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setReport)
      .catch(() => setReport(null));
  }, [d?.id, d?.evidence?.url]);
  return report;
}

function LiveDeal({ id, data }) {
  const { w, params } = data;
  const [d, setD] = useState(undefined);
  const [now, setNow] = useState(Date.now());
  const load = useCallback(async () => {
    const [deal, t] = await Promise.all([C.getDeal(id), C.chainNow()]);
    setD(deal);
    setNow(t);
    await data.refresh();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    load().catch(() => setD(null));
    const t = setInterval(() => load().catch(() => {}), 15000);
    return () => clearInterval(t);
  }, [load]);
  const [run, busy] = useTx(load);
  const report = useReport(d);

  if (d === undefined) return <section className="wrap"><p>Loading deal #{id}…</p></section>;
  if (d === null) return <section className="wrap empty"><h2>Deal #{id} not found</h2></section>;

  const me = w.account;
  const role = same(me, d.buyer) ? "buyer" : same(me, d.seller) ? "seller" : null;
  const link = `${window.location.origin}${window.location.pathname}#/app/deal/${d.id}`;
  const view = { ...d, acceptedAt: d.status !== "Open" && d.status !== "Cancelled" ? 1 : null };

  return (
    <section>
      <div className="wrap grid" style={{ gap: 26 }}>
        <div>
          <div className="row" style={{ marginBottom: 10 }}>
            <Badge status={d.status} />
            <span className="muted">
              Deal #{d.id} · {d.kind === "influencer" ? `Paid post · ${d.platform}` : "Custom work"} · fee {d.feeBps ? d.feeBps / 100 + "%" : "set on accept"}
            </span>
          </div>
          <h2 style={{ marginBottom: 8 }}>{d.title || `Deal #${d.id}`}</h2>
          <p style={{ fontSize: 22 }}>
            <b>{usd(d.amount)}</b> locked by <Addr a={d.buyer} /> for{" "}
            {d.seller === ZERO ? "whoever accepts (open link)" : <Addr a={d.seller} />} {d.sellerHandle && `(${d.sellerHandle})`}
          </p>
        </div>

        <div className="linkbox">
          <code>{link}</code>
          <button className="btn sm" onClick={() => navigator.clipboard.writeText(link)}>Copy link</button>
        </div>
        <Timeline d={view} />

        <div className="grid g2" style={{ alignItems: "start" }}>
          <div className="grid" style={{ gap: 22 }}>
            <div className="card">
              <h3>{role ? `You're the ${role}` : me ? "You're viewing" : "Status"}</h3>
              {busy ? <p><b>{busy}</b></p> : <LiveActions d={d} role={role} me={me} now={now} run={run} params={params} />}
            </div>
            {d.evidence && <LiveEvidence d={d} report={report} />}
            {d.rounds.map((r) => (
              <LiveRound key={r.n} d={d} r={r} me={me} role={role} now={now} run={run} busy={busy} params={params} />
            ))}
          </div>
          <div className="card">
            <h3>Terms</h3>
            <p style={{ whiteSpace: "pre-wrap" }}>{d.requirements}</p>
            <dl className="kv small" style={{ marginTop: 14 }}>
              <dt>Deadline</dt><dd>{when(d.deadline)} ({rel(d.deadline - now)})</dd>
              <dt>Review window</dt><dd>{d.reviewWindow / 86400000} days after delivery</dd>
              {d.kind === "influencer" && (
                <>
                  {d.mustMention && (<><dt>Must tag</dt><dd>{d.mustMention}</dd></>)}
                  <dt>Stays up</dt><dd>{d.stayUpDays} days</dd>
                  <dt>Disclosure</dt><dd>{d.disclosure ? "Required" : "Not required"}</dd>
                </>
              )}
              <dt>Seller bond</dt><dd>{d.bond} CRY</dd>
              <dt>Dispute fee</dt><dd>{usd(d.disputeFee)} (appeal {usd(d.appealFee)})</dd>
              <dt>Terms hash</dt><dd className="mono small" style={{ wordBreak: "break-all" }}>{d.termsHash}</dd>
              <dt>Contract</dt><dd><Addr a={DEPLOYMENT.escrow} /></dd>
            </dl>
          </div>
        </div>
      </div>
    </section>
  );
}

function LiveActions({ d, role, me, now, run, params }) {
  const [url, setUrl] = useState("");
  const [reason, setReason] = useState("");
  const [disputing, setDisputing] = useState(false);
  if (!me) return <p>Connect a wallet to act on this deal.</p>;
  const reviewEnd = d.deliveredAt ? d.deliveredAt + d.reviewWindow : null;

  switch (d.status) {
    case "Open": {
      const canAccept = !role ? d.seller === ZERO : role === "seller";
      if (role === "buyer")
        return (
          <>
            <p>Waiting for the seller to accept. Nobody has, so you can still take the money back.</p>
            <button className="btn ghost" onClick={() => run((s) => C.cancel(d.id, s), "Cancelled. USDC returned.")}>Cancel & refund</button>
          </>
        );
      if (canAccept)
        return (
          <>
            <p>
              Accepting locks your {d.bond} CRY bond until the deal ends. You get it back unless you miss the deadline or lose a
              dispute ({d.bondSlashBps / 100}% goes to the buyer). Read the terms first: accepting confirms their hash.
            </p>
            {params?.paused ? <p><b>Paused: acceptances are temporarily off.</b></p> : (
              <button className="btn" onClick={() => run((s) => C.accept(d, s), "Accepted. Bond locked. Go make it.")}>Accept & lock bond</button>
            )}
          </>
        );
      return <p>Waiting for the named seller to accept.</p>;
    }
    case "Active":
      if (now > d.deadline)
        return (
          <>
            <p><b>The seller missed the deadline.</b> The buyer gets a full refund plus {d.bondSlashBps / 100}% of the bond.</p>
            <button className="btn" onClick={() => run((s) => C.refundGhosted(d.id, s), "Refunded.")}>Refund the buyer</button>
          </>
        );
      if (role === "seller")
        return (
          <form onSubmit={(e) => { e.preventDefault(); run((s) => C.deliver(d.id, url.trim(), s), "Delivered. The review clock is running."); }}>
            <p>Deliver {rel(d.deadline - now)}.</p>
            <div className="field">
              <label htmlFor="ev">{d.kind === "influencer" ? "Post link" : "Delivery link"}</label>
              <input id="ev" required maxLength={500} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://x.com/you/status/…" />
              <p className="hint">The verifier reads the post from the platform. Don't delete it during the stay-up period.</p>
            </div>
            <button className="btn">Submit delivery</button>
          </form>
        );
      if (role === "buyer")
        return (
          <>
            <p>Seller has until {when(d.deadline)} ({rel(d.deadline - now)}). Already happy? Release early.</p>
            <button className="btn ghost" onClick={() => run((s) => C.approveRelease(d.id, s), "Released.")}>Release early</button>
          </>
        );
      return <p>Seller is working on it.</p>;
    case "Delivered": {
      const open = now < reviewEnd;
      return (
        <>
          <p>{open ? `Review window closes ${rel(reviewEnd - now)}. No objection = automatic release.` : "Review window closed with no dispute. Anyone can release."}</p>
          <div className="row">
            {role === "buyer" && <button className="btn" onClick={() => run((s) => C.approveRelease(d.id, s), "Released. Seller paid.")}>Approve & release</button>}
            {!open && <button className="btn" onClick={() => run((s) => C.claimAfterReview(d.id, s), "Released to seller.")}>Release now</button>}
            {open && role && !disputing && <button className="btn ghost" onClick={() => setDisputing(true)}>Dispute</button>}
          </div>
          {disputing && open && role && (
            <form style={{ marginTop: 18 }} onSubmit={(e) => { e.preventDefault(); run((s) => C.openDispute(d, reason, s), "Dispute opened. Reviewers are being drawn."); }}>
              <div className="field">
                <label htmlFor="reason">What went wrong?</label>
                <textarea id="reason" required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
                <p className="hint">Public and permanent. Costs {usd(d.disputeFee)}, paid to reviewers who vote with the majority.</p>
              </div>
              <button className="btn danger">Open dispute</button>
            </form>
          )}
        </>
      );
    }
    case "Disputed":
      return <p>Under review. See the panel below.</p>;
    default:
      return <p>This deal is closed ({d.status}). Anything owed to you that couldn't be sent directly shows as “Withdraw” in the black bar.</p>;
  }
}

function LiveEvidence({ d, report }) {
  return (
    <div className="card blue">
      <h3>Delivery</h3>
      <p><a href={d.evidence.url} target="_blank" rel="noreferrer nofollow">{d.evidence.url}</a></p>
      {report === undefined ? (
        <p className="small">Loading verifier report…</p>
      ) : !report ? (
        <p className="hint">No automated report{VERIFIER_URL ? " yet" : " (verifier not configured)"}. Check the post yourself.</p>
      ) : (
        <>
          <p><b>{report.summary}</b> <span className="small muted">checked {when(report.checkedAt)}</span></p>
          <ul className="checks">
            {report.checks.map((c) => (
              <li key={c.id}>
                <span className={`mark ${c.state}`}>{c.state === "pass" ? "✓" : c.state === "fail" ? "✕" : "…"}</span>
                <span><b>{c.label}</b><br /><span className="small muted">{c.detail}</span></span>
              </li>
            ))}
          </ul>
          <p className="hint mono" style={{ wordBreak: "break-all" }}>Signed by verifier {short(report.signer)}</p>
        </>
      )}
    </div>
  );
}

function LiveRound({ d, r, me, role, now, run, busy, params }) {
  const [choice, setChoice] = useState(null);
  const isCurrent = r.n === d.round && d.status === "Disputed";
  const amJuror = r.jurors.some((j) => same(j, me));
  const mine = amJuror ? r.jurors.find((j) => same(j, me)) : null;
  const saved = isCurrent && mine ? C.savedVote(d.id, r.n) : null;
  const drawn = r.jurors.length > 0;
  const allCommitted = drawn && r.commits === r.jurors.length;
  const inCommit = drawn && !r.ruling && now < r.commitEnd && !allCommitted;
  const inReveal = drawn && !r.ruling && (now >= r.commitEnd || allCommitted) && now < r.revealEnd;
  const revealed = r.sellerVotes + r.buyerVotes;
  const canTally = drawn && !r.ruling && (now >= r.revealEnd || revealed === r.jurors.length);
  const loser = r.ruling === "Split" ? ["buyer", "seller"] : r.ruling === "Seller" ? ["buyer"] : r.ruling === "Buyer" ? ["seller"] : [];

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3 style={{ margin: 0 }}>{r.n === 1 ? "Review panel" : "Appeal panel"}</h3>
        <span className="badge">
          {r.ruling ? `Ruling: ${r.ruling}` : !drawn ? "drawing" : inCommit ? `${r.commits}/${r.jurors.length} sealed` : `${revealed}/${r.jurors.length} revealed`}
        </span>
      </div>
      <p className="small muted" style={{ marginTop: 8 }}>
        Opened by <Addr a={r.opener} /> · fee pool {usd(r.feePool)}
        {inCommit && ` · sealed votes until ${when(r.commitEnd)}`}
        {inReveal && ` · reveal by ${when(r.revealEnd)}`}
      </p>

      {!drawn && isCurrent && (
        <>
          <p>Drawing reviewers with Chainlink VRF. This normally takes a minute.</p>
          <div className="row">
            {now >= r.lastRequestAt + (params?.redrawDelay ?? 3600000) && (
              <button className="btn sm ghost" disabled={!!busy} onClick={() => run((s) => C.requestRedraw(d.id, s), "New draw requested.")}>Request a new draw</button>
            )}
            {now >= r.openedAt + (params?.maxDrawDelay ?? 7 * 86400000) && (
              <button className="btn sm" disabled={!!busy} onClick={() => run((s) => C.resolveStalled(d.id, s), "Resolved without a panel.")}>
                Resolve without panel
              </button>
            )}
          </div>
        </>
      )}

      {r.jurors.map((j) => (
        <div className="juror" key={j}>
          <span className="avatar">{j.slice(2, 3).toUpperCase()}</span>
          <span className="name"><Addr a={j} /> {same(j, me) && <b>(you)</b>}</span>
          <span className="small">
            {r.votes[j] !== "None" ? `voted ${r.votes[j] === "Seller" ? "pay seller" : "refund buyer"}` : r.committed[j] ? "sealed ✓" : r.ruling ? "didn't vote" : "deciding…"}
          </span>
        </div>
      ))}

      {isCurrent && mine && inCommit && !r.committed[mine] && (
        <div style={{ marginTop: 16 }}>
          <p className="small">Your vote stays sealed until the reveal phase. You'll sign a free message to create your secret salt.</p>
          <div className="row">
            {["Seller", "Buyer"].map((x) => (
              <button key={x} className={`pill ${choice === x ? "on" : ""}`} onClick={() => setChoice(x)}>
                {x === "Seller" ? "Pay seller" : "Refund buyer"}
              </button>
            ))}
            <button className="btn sm" disabled={!choice || !!busy} onClick={() => run((s) => C.commitVote(d.id, r.n, choice, s), "Vote sealed. Come back to reveal.")}>
              Seal vote
            </button>
          </div>
        </div>
      )}
      {isCurrent && mine && inReveal && r.committed[mine] && r.votes[mine] === "None" && (
        <div style={{ marginTop: 16 }}>
          {saved ? (
            <p className="small">You sealed: <b>{saved.ruling === "Seller" ? "pay seller" : "refund buyer"}</b>.</p>
          ) : (
            <div className="row">
              <span className="small">This device doesn't remember your choice. Pick what you sealed:</span>
              {["Seller", "Buyer"].map((x) => (
                <button key={x} className={`pill ${choice === x ? "on" : ""}`} onClick={() => setChoice(x)}>{x}</button>
              ))}
            </div>
          )}
          <button className="btn sm" style={{ marginTop: 10 }} disabled={!!busy} onClick={() => run((s) => C.revealVote(d.id, r.n, s, choice), "Vote revealed.")}>
            Reveal vote
          </button>
        </div>
      )}

      <div className="row" style={{ marginTop: 16 }}>
        {isCurrent && canTally && <button className="btn" disabled={!!busy} onClick={() => run((s) => C.tally(d.id, s), "Votes counted.")}>Count votes</button>}
        {isCurrent && r.ruling && r.n === 1 && now < r.appealEnd && loser.includes(role) && (
          <button className="btn ghost" disabled={!!busy} onClick={() => run((s) => C.appeal(d, "Appeal requested by " + role, s), "Appeal filed.")}>
            Appeal ({usd(d.appealFee)})
          </button>
        )}
        {isCurrent && r.ruling && r.n === 1 && now >= r.appealEnd && (
          <button className="btn" disabled={!!busy} onClick={() => run((s) => C.finalize(d.id, s), "Ruling executed.")}>Execute ruling</button>
        )}
      </div>
      {isCurrent && r.ruling && r.n === 1 && now < r.appealEnd && (
        <p className="hint" style={{ marginTop: 10 }}>Appeal window closes {rel(r.appealEnd - now)}.</p>
      )}
    </div>
  );
}

function LiveReview({ data }) {
  const { acct, params } = data;
  const [run, busy] = useTx(data.refresh);
  const [amt, setAmt] = useState("");
  if (!acct || !params) return <section><div className="wrap"><NeedWallet /></div></section>;
  const locked = Date.now() < acct.unlockAt;

  return (
    <section>
      <div className="wrap grid" style={{ gap: 26 }}>
        <h2 style={{ margin: 0 }}>Reviewer desk</h2>
        <div className="grid g2" style={{ alignItems: "start" }}>
          <div className="card">
            <h3>Your stake</h3>
            <dl className="kv">
              <dt>Staked</dt><dd>{acct.staked.toLocaleString()} CRY</dd>
              <dt>Reviewer</dt><dd>{acct.reviewer ? "In the pool" : "Not in the pool"}</dd>
              <dt>Open cases</dt><dd>{acct.activeCases}</dd>
              <dt>Unlocks</dt><dd>{acct.unlockAt ? when(acct.unlockAt) : "—"}</dd>
              <dt>Your deal fee</dt><dd>{acct.feeBps / 100}%</dd>
            </dl>
            <p className="hint">
              Reviewers need {params.minReviewerStake.toLocaleString()} CRY. {params.discountThreshold.toLocaleString()} CRY gets you {params.stakerFeeBps / 100}% deal fees.
              New stake is locked for the cooldown period.
            </p>
            <div className="row" style={{ marginTop: 12 }}>
              <input type="number" min="0" placeholder="CRY amount" value={amt} onChange={(e) => setAmt(e.target.value)} style={{ maxWidth: 180 }} />
              <button className="btn sm" disabled={!amt || !!busy} onClick={() => run((s) => C.stake(amt, s), "Staked.")}>Stake</button>
              <button className="btn sm ghost" disabled={!amt || !!busy || locked || acct.reviewer || acct.activeCases > 0}
                onClick={() => run((s) => C.unstake(amt, s), "Unstaked.")}>Unstake</button>
            </div>
            <div className="row" style={{ marginTop: 12 }}>
              {!acct.reviewer ? (
                <button className="btn" disabled={acct.staked < params.minReviewerStake || !!busy} onClick={() => run((s) => C.joinReviewers(s), "You're in the reviewer pool.")}>
                  Join reviewer pool
                </button>
              ) : (
                <button className="btn ghost" disabled={!!busy} onClick={() => run((s) => C.leaveReviewers(s), "Left the pool. Cooldown started.")}>
                  Leave pool
                </button>
              )}
            </div>
            {busy && <p><b>{busy}</b></p>}
          </div>
          <div className="card">
            <h3>Your cases</h3>
            {acct.cases.length === 0 ? (
              <p className="muted">No cases yet. When you're drawn, the deal shows up here. Votes are sealed, then revealed.</p>
            ) : (
              acct.cases.map((id) => (
                <a key={id} className="deal-row" href={`#/app/deal/${id}`}>
                  <b className="t">Deal #{id}</b>
                  <span />
                  <span className="badge">Open</span>
                </a>
              ))
            )}
            <p className="hint" style={{ marginTop: 12 }}>
              Vote with the majority to earn the dispute fee and a share of slashed stake. Not voting, or voting against the
              majority, costs you stake.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
