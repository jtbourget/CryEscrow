import "../polyfills.js"; // must run before the Solana libraries load
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import * as C from "../chain/escrow.js";
import { CLUSTER, CLUSTER_NAME, DEPLOYMENT, IS_MAINNET, VERIFIER_URL, explorer } from "../chain/config.js";
import { connect, disconnect, subscribeWallet, walletState } from "../chain/wallet.js";
import { VERIFIER_PUBKEY, verifyReport } from "../chain/report.js";
import { DealForm } from "../pages/NewDeal.jsx";
import { Timeline } from "../pages/DealPage.jsx";
import NftGallery from "./NftGallery.jsx";
import { Badge, dur, go, rel, usd, useToast, when } from "../ui.jsx";

// ------------------------------------------------------------------ hooks

const useWallet = () => useSyncExternalStore(subscribeWallet, walletState);
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
const same = (a, b) => !!a && !!b && a === b;
const DEAL_ID = /^\/app\/deal\/([1-9A-HJ-NP-Za-km-z]{32,44})/;

const FRIENDLY = {
  NotAllowed: "Your wallet can't do that on this deal.",
  BadState: "The deal has moved on. Refresh and try again.",
  TooEarly: "Too early for that.",
  TooLate: "Too late: that window has closed.",
  AmountOutOfRange: "Amount is outside the allowed deal size.",
  BadParams: "Something in the input isn't valid.",
  Paused: "New deals are paused right now.",
  TermsMismatch: "The terms changed since you loaded them. Refresh and read them again.",
  NothingToClaim: "Nothing left to claim here.",
  CommitmentMismatch: "That isn't the vote you sealed. Pick the other option.",
  RandomnessNotRevealed: "The random draw isn't revealed yet. Try again in a minute.",
  InsufficientFunds: "Not enough tokens or SOL in your wallet for this.",
  NotEnoughUsdc: "Not enough USDC in your wallet.",
  AccountNotInitialized: "You don't have that token in this wallet yet.",
  NotEnoughTokens: "Not enough CRY in your wallet for the mint price.",
  AllowedMintLimitReached: "This wallet has minted the maximum allowed.",
  CandyMachineEmpty: "Sold out: every NFT has been minted.",
  MintNotLive: "Minting hasn't started yet.",
};

function errText(e) {
  const all = `${e?.message || ""}`;
  if (/User rejected|denied|rejected the request/i.test(all)) return "Cancelled in wallet";
  if (e?.code && FRIENDLY[e.code]) return FRIENDLY[e.code];
  if (/AccountNotFound|no record of a prior credit/i.test(all)) return "This wallet needs a little SOL for network fees.";
  return all.split("\n")[0] || String(e);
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
    if (w.publicKey) setAcct(await C.getAccount(w.publicKey.toBase58()));
    else setAcct(null);
  }, [w.publicKey]);
  useEffect(() => {
    refresh().catch(console.error);
    const t = setInterval(() => refresh().catch(() => {}), 15000);
    return () => clearInterval(t);
  }, [refresh]);
  return { w, params, acct, refresh };
}

const Addr = ({ a }) => (
  <a className="mono" href={explorer("address", a)} target="_blank" rel="noreferrer" title={a}>{short(a)}</a>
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
            <h2>Opening soon</h2>
            <p>Cry Escrow isn't open on {CLUSTER_NAME} yet. Check back soon.</p>
            <a className="btn" href="#/">Back home</a>
          </div>
        </div>
      </section>
    );
  }

  if (IS_MAINNET && !import.meta.env.VITE_TOS_URL) {
    return (
      <section>
        <div className="wrap">
          <div className="card">
            <h2>Not open yet</h2>
            <p>Live deals on Solana open once the Terms of Service are published.</p>
            <a className="btn" href="#/">Back home</a>
          </div>
        </div>
      </section>
    );
  }

  let page;
  const m = path.match(DEAL_ID);
  const accepted = localStorage.getItem("cry-risks-accepted") === "1";
  if (!accepted) page = <AcceptRisks />;
  else if (m) page = <LiveDeal id={m[1]} data={data} />;
  else if (path === "/app/new") page = <LiveNew data={data} />;
  else if (path === "/app/review") page = <LiveReview data={data} />;
  else if (path === "/app/nft") page = <LiveNft data={data} />;
  else page = <LiveDeals data={data} />;

  return (
    <>
      <div className="demobar">
        <div className="wrap">
          <span><b style={{ color: "var(--blue)" }}>LIVE</b> · {CLUSTER_NAME}</span>
          {w.wallets.length === 0 ? (
            <span>Install a Solana wallet (Phantom, Solflare or Backpack) to continue</span>
          ) : !w.publicKey ? (
            w.wallets.map((x) => (
              <button key={x.name} className="chip" disabled={!!busy} onClick={() => run(() => connect(x.name))}>
                Connect {w.wallets.length > 1 ? x.name : "wallet"}
              </button>
            ))
          ) : (
            <button className="chip mono" title="Disconnect" onClick={() => disconnect()}>{short(w.publicKey.toBase58())} ✕</button>
          )}
          {acct && (
            <span className="mono">
              {acct.usdc.toLocaleString()} USDC · {acct.cry.toLocaleString()} CRY
            </span>
          )}
          {acct && acct.sol < 0.02 && <b>Add a little SOL for fees and deposits</b>}
          <span className="spacer" />
          {params?.paused && <b>New deals paused</b>}
        </div>
      </div>
      {page}
    </>
  );
}

const TOS_URL = import.meta.env.VITE_TOS_URL;
const PRIVACY_URL = import.meta.env.VITE_PRIVACY_URL;

function AcceptRisks() {
  const [ok, setOk] = useState(false);
  return (
    <section>
      <div className="wrap" style={{ maxWidth: 760 }}>
        <div className="card">
          <h2>Before you use real money</h2>
          <ul>
            <li>Deals settle on {CLUSTER_NAME} in USDC through an on-chain program. Transactions can't be reversed.</li>
            <li>Disputes are decided by staked reviewers, with one appeal. They can be wrong.</li>
            <li>Programs can have bugs, even after an audit. Only lock what you can afford to lose.</li>
            <li>Each deal holds a small SOL deposit for its accounts. It goes back to the buyer when the deal is closed.</li>
          </ul>
          <p>
            <a href="#/terms">Read the full terms & risks</a>
            {TOS_URL && <> · <a href={TOS_URL} target="_blank" rel="noreferrer">Terms of Service</a></>}
            {PRIVACY_URL && <> · <a href={PRIVACY_URL} target="_blank" rel="noreferrer">Privacy Policy</a></>}
          </p>
          <label className="check" style={{ margin: "16px 0" }}>
            <input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} />
            {TOS_URL ? "I've read and agree to the Terms of Service, and I accept the risks above." : "I've read the terms and risks and accept them."}
          </label>
          <button className="btn" disabled={!ok} onClick={() => { localStorage.setItem("cry-risks-accepted", "1"); window.location.reload(); }}>
            Continue
          </button>
        </div>
      </div>
    </section>
  );
}

function NeedWallet() {
  return (
    <div className="card blue">
      Connect a Solana wallet (black bar above) to continue. Make sure it's set to {CLUSTER_NAME}.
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
  const deals = acct?.deals ?? null;
  const mine = data.w.publicKey?.toBase58();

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
                    <b className="t">{d.title || `Deal ${short(d.id)}`}</b>
                    <br />
                    <span className="small muted">
                      {short(d.id)} · {same(d.buyer, mine) ? "you're buying" : "you're selling"} · deadline {when(d.deadline)}
                      {owedTo(d, mine) && " · payout ready"}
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

/** What a settled deal still owes `who`, if anything. */
function owedTo(d, who) {
  const side = same(d.buyer, who) ? "buyer" : same(d.seller, who) ? "seller" : null;
  if (!side) return null;
  const o = d.owed[side];
  return o.usdc > 0 || o.cry > 0 ? { side, ...o } : null;
}

function useReport(d) {
  const [report, setReport] = useState(undefined);
  useEffect(() => {
    if (!d?.evidence || !VERIFIER_URL) return setReport(null);
    fetch(`${VERIFIER_URL}/reports/${CLUSTER}/${d.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((r) => setReport(r && (verifyReport(r) ? r : { invalid: true })))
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

  if (d === undefined) return <section className="wrap"><p>Loading deal {short(id)}…</p></section>;
  if (d === null) return <section className="wrap empty"><h2>Deal {short(id)} not found</h2><p>It may have been closed after paying out.</p></section>;

  const me = w.publicKey?.toBase58() ?? null;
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
              Deal {short(d.id)} · {d.kind === "influencer" ? `Paid post · ${d.platform}` : "Custom work"} · fee {d.feeBps ? d.feeBps / 100 + "%" : "set on accept"}
            </span>
          </div>
          <h2 style={{ marginBottom: 8 }}>{d.title || `Deal ${short(d.id)}`}</h2>
          <p style={{ fontSize: 22 }}>
            <b>{usd(d.amount)}</b> locked by <Addr a={d.buyer} /> for{" "}
            {d.seller === C.OPEN_SELLER ? "whoever accepts (open link)" : <Addr a={d.seller} />} {d.sellerHandle && `(${d.sellerHandle})`}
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
              <dt>Deal account</dt><dd><Addr a={d.id} /></dd>
              <dt>Program</dt><dd><Addr a={DEPLOYMENT.programId} /></dd>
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
      const canAccept = !role ? d.seller === C.OPEN_SELLER : role === "seller";
      if (role === "buyer")
        return (
          <>
            <p>Waiting for the seller to accept. Nobody has, so you can still take the money back.</p>
            <button className="btn ghost" onClick={() => run((s) => C.cancel(d.id, s), "Cancelled. Claim your USDC below.")}>Cancel & refund</button>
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
            <button className="btn" onClick={() => run((s) => C.refundGhosted(d.id, s), "Refunded. The buyer can claim now.")}>Refund the buyer</button>
          </>
        );
      if (role === "seller")
        return (
          <form onSubmit={(e) => { e.preventDefault(); run((s) => C.deliver(d.id, url.trim(), s), "Delivered. The review clock is running."); }}>
            <p>Deliver {rel(d.deadline - now)}.</p>
            <div className="field">
              <label htmlFor="ev">{d.kind === "influencer" ? "Post link" : "Delivery link"}</label>
              <input id="ev" required maxLength={200} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://x.com/you/status/…" />
              <p className="hint">The verifier reads the post from the platform. Don't delete it during the stay-up period.</p>
            </div>
            <button className="btn">Submit delivery</button>
          </form>
        );
      if (role === "buyer")
        return (
          <>
            <p>Seller has until {when(d.deadline)} ({rel(d.deadline - now)}). Already happy? Release early.</p>
            <button className="btn ghost" onClick={() => run((s) => C.approveRelease(d.id, s), "Released. The seller can claim now.")}>Release early</button>
          </>
        );
      return <p>Seller is working on it.</p>;
    case "Delivered": {
      const open = now < reviewEnd;
      return (
        <>
          <p>{open ? `Review window closes ${rel(reviewEnd - now)}. No objection = automatic release.` : "Review window closed with no dispute. Anyone can release."}</p>
          <div className="row">
            {role === "buyer" && <button className="btn" onClick={() => run((s) => C.approveRelease(d.id, s), "Released. The seller can claim now.")}>Approve & release</button>}
            {!open && <button className="btn" onClick={() => run((s) => C.claimAfterReview(d.id, s), "Released. The seller can claim now.")}>Release now</button>}
            {open && role && !disputing && <button className="btn ghost" onClick={() => setDisputing(true)}>Dispute</button>}
          </div>
          {disputing && open && role && (
            <form style={{ marginTop: 18 }} onSubmit={(e) => { e.preventDefault(); run((s) => C.openDispute(d, reason, s), "Dispute opened. Reviewers are being drawn."); }}>
              <div className="field">
                <label htmlFor="reason">What went wrong?</label>
                <textarea id="reason" required maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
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
      return <Payouts d={d} me={me} run={run} />;
  }
}

/** Settled deals pay out by claim, one side at a time, so one side's frozen account can't block the other. */
function Payouts({ d, me, run }) {
  const mine = owedTo(d, me);
  const pending = ["buyer", "seller", "treasury"].filter((p) => d.owed[p].usdc > 0 || d.owed[p].cry > 0);
  const amount = (o) => [o.usdc > 0 && usd(o.usdc), o.cry > 0 && `${o.cry} CRY`].filter(Boolean).join(" + ");
  const drained = pending.length === 0 && d.jurorFees === 0;
  return (
    <>
      <p>This deal is settled ({d.status}).</p>
      {mine ? (
        <button className="btn" onClick={() => run((s) => C.claim(d, mine.side, s), "Paid out to your wallet.")}>
          Claim {amount(mine)}
        </button>
      ) : null}
      {pending.filter((p) => p !== mine?.side).map((p) => (
        <p key={p} className="small">
          Still owed to the {p}: {amount(d.owed[p])}.{" "}
          <button className="chip" onClick={() => run((s) => C.claim(d, p, s), `Paid out to the ${p}.`)}>Send it</button>
        </p>
      ))}
      {drained && same(d.buyer, me) && (
        <button className="btn ghost" onClick={() => run((s) => C.closeDeal(d, s), "Closed. SOL deposit returned.")}>
          Close deal & get SOL deposit back
        </button>
      )}
      {drained && !same(d.buyer, me) && <p className="small muted">Everything is paid out.</p>}
    </>
  );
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
      ) : report.invalid ? (
        <p className="hint">
          The verifier's report isn't signed by the published key{VERIFIER_PUBKEY ? "" : " (none configured)"}, so it's hidden. Check the post yourself.
        </p>
      ) : (
        <>
          <p><b>{report.summary}</b> <span className="small muted">checked {when(report.checkedAt)} · signed by verifier <span className="mono">{report.signer.slice(0, 4)}…{report.signer.slice(-4)}</span></span></p>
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
  const seated = drawn && r.seated;
  const allCommitted = seated && r.commits === r.jurors.length;
  const inCommit = seated && !r.ruling && now < r.commitEnd && !allCommitted;
  const inReveal = seated && !r.ruling && (now >= r.commitEnd || allCommitted) && now < r.revealEnd;
  const revealed = r.sellerVotes + r.buyerVotes;
  const canTally = seated && !r.ruling && (now >= r.revealEnd || revealed === r.jurors.length);
  const loser = r.ruling === "Split" ? ["buyer", "seller"] : r.ruling === "Seller" ? ["buyer"] : r.ruling === "Buyer" ? ["seller"] : [];
  const coherent = mine && r.ruling && r.votes[mine] !== "None" && (r.ruling === "Split" || r.votes[mine] === r.ruling);

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3 style={{ margin: 0 }}>{r.n === 1 ? "Review panel" : "Appeal panel"}</h3>
        <span className="badge">
          {r.ruling ? `Ruling: ${r.ruling}` : !drawn ? "drawing" : !seated ? "drawn" : inCommit ? `${r.commits}/${r.jurors.length} sealed` : `${revealed}/${r.jurors.length} revealed`}
        </span>
      </div>
      <p className="small muted" style={{ marginTop: 8 }}>
        Opened by <Addr a={r.opener} /> · fee pool {usd(r.feePool)}
        {inCommit && ` · sealed votes until ${when(r.commitEnd)}`}
        {inReveal && ` · reveal by ${when(r.revealEnd)}`}
      </p>

      {!seated && isCurrent && !r.tallied && (
        <>
          {!drawn ? (
            <p>
              Reviewers are drawn from the staked pool with Switchboard randomness. The keeper usually does it within minutes
              {r.drawCommits > 0 ? ` (draw attempt ${r.drawCommits})` : ""}.
            </p>
          ) : (
            <p>Reviewers drawn. Seating them locks their stake for this case and starts the voting clock.</p>
          )}
          <div className="row">
            {drawn && (
              <button className="btn sm" disabled={!!busy} onClick={() => run((s) => C.seatJurors(d, s), "Panel seated. Voting is open.")}>Seat panel</button>
            )}
            {now >= r.openedAt + (params?.maxDrawDelay ?? 3 * 86400000) && (
              <button className="btn sm" disabled={!!busy} onClick={() => run((s) => C.resolveStalled(d, s), "Resolved without a panel.")}>
                Resolve without panel
              </button>
            )}
          </div>
        </>
      )}

      {r.jurors.map((j) => (
        <div className="juror" key={j}>
          <span className="avatar">{j.slice(0, 1).toUpperCase()}</span>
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
        {isCurrent && canTally && <button className="btn" disabled={!!busy} onClick={() => run((s) => C.tally(d, s), "Votes counted.")}>Count votes</button>}
        {coherent && r.feeShare > 0 && !r.feeClaimed[mine] && (
          <button className="btn" disabled={!!busy} onClick={() => run((s) => C.claimJurorFee(d, r.n, mine, s), "Reviewer fee paid.")}>
            Claim {usd(r.feeShare)} reviewer fee
          </button>
        )}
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
  const waitLabel = dur(params.joinDelay);
  const waiting = acct.reviewer && acct.drawableFrom && acct.drawableFrom > Date.now();
  const status = acct.reviewer
    ? waiting
      ? { badge: "Waiting", text: <>You're in the pool. New reviewers wait {waitLabel} before they can be drawn: you're eligible from <b>{when(acct.drawableFrom)}</b>.</> }
      : { badge: "Reviewer", text: <>You're an active reviewer. When you're drawn for a dispute, it shows up under <b>Your cases</b> and you'll have a deadline to vote.</> }
    : acct.staked >= params.minReviewerStake
      ? { badge: "Next step", text: <>You've staked enough. Click <b>Join reviewer pool</b>. You can be drawn {waitLabel} after joining.</> }
      : { badge: "Not a reviewer", text: <>Stake at least {params.minReviewerStake.toLocaleString()} CRY, then join the pool. Staked CRY leaves your wallet and shows here instead.</> };

  return (
    <section>
      <div className="wrap grid" style={{ gap: 26 }}>
        <h2 style={{ margin: 0 }}>Reviewer desk</h2>
        <div className="grid g2" style={{ alignItems: "start" }}>
          <div className="card">
            <h3>Your stake</h3>
            <div className={`reviewer-status ${status.badge === "Reviewer" ? "on" : ""}`}>
              <span className="badge">{status.badge}</span>
              <p>{status.text}</p>
            </div>
            <dl className="kv">
              <dt>Staked</dt><dd>{acct.staked.toLocaleString()} CRY</dd>
              <dt>Reviewer</dt><dd>{!acct.reviewer ? "Not in the pool" : waiting ? `Drawable from ${when(acct.drawableFrom)}` : "Active"}</dd>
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
                <button className="btn" disabled={acct.staked < params.minReviewerStake || !!busy} onClick={() => run((s) => C.joinReviewers(s), `You're in the reviewer pool. You can be drawn in ${waitLabel}.`)}>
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
                  <b className="t mono">Deal {short(id)}</b>
                  <span />
                  <span className="small">View →</span>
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

// ------------------------------------------------------------------ Everybody Cries NFTs

function NftCard({ n, perks, run, busy }) {
  const [meta, setMeta] = useState(null);
  useEffect(() => {
    let live = true;
    import("../chain/mint.js").then((M) => M.nftMetadata(n.uri)).then((m) => live && setMeta(m));
    return () => { live = false; };
  }, [n.uri]);
  const character = meta?.attributes?.find((a) => a.trait_type === "Character")?.value;
  const fee = `${perks.holderFeeBps / 100}% fees`;
  return (
    <div className="nft">
      {meta?.image ? <img src={meta.image} alt={n.name} loading="lazy" /> : <div className="nft-ph" aria-hidden="true" />}
      <div className="nft-body">
        <b>{n.name}</b>
        {character && <span className="muted small">{character}</span>}
        {n.active ? (
          <span className="badge on">{fee} active</span>
        ) : n.registered ? (
          <span className="badge">{fee} from {when(n.activeFrom)}</span>
        ) : (
          <button className="btn sm" disabled={!!busy} onClick={() => run((s) => C.registerNft(n.asset, s), `Registered. ${fee} start in ${dur(perks.activationDelay)}.`)}>
            Register for {fee}
          </button>
        )}
      </div>
    </div>
  );
}

function LiveNft({ data }) {
  const { acct, w } = data;
  const [status, setStatus] = useState(null);
  const [supply, setSupply] = useState(null);
  const load = useCallback(async () => {
    const M = await import("../chain/mint.js");
    setSupply(await M.mintStatus().catch(() => null));
    setStatus(w.publicKey ? await C.nftStatus(w.publicKey) : await C.getPerks().then((perks) => ({ perks, nfts: [] })));
  }, [w.publicKey]);
  const refresh = useCallback(async () => { await load(); await data.refresh(); }, [load, data]);
  const [run, busy] = useTx(refresh);
  useEffect(() => { load().catch(console.error); }, [load]);

  if (!C.NFT) {
    return <section><div className="wrap"><div className="card"><h2>Everybody Cries</h2><p>The NFT collection isn't live on {CLUSTER_NAME} yet.</p></div></div></section>;
  }
  const { priceCry, limitPerWallet, name, paused } = C.NFT;
  const perks = status?.perks;
  const soldOut = supply && supply.minted >= supply.available;
  const short_ = acct && acct.cry < priceCry;
  const mint = () => run(async (s) => {
    const M = await import("../chain/mint.js");
    return M.mintNft(s);
  }, "Minted! Register it below to turn on 0% fees.");

  return (
    <section>
      <div className="wrap grid" style={{ gap: 26 }}>
        <div className="grid g2" style={{ alignItems: "start" }}>
          <div className="card blue">
            <h2 style={{ marginTop: 0 }}>{name}</h2>
            <p>
              {supply ? `${supply.available.toLocaleString()} ` : ""}crying characters, minted with CRY.
              {perks && <> Holders pay <b>{perks.holderFeeBps / 100}% protocol fees</b> on every Cry Escrow deal they're part of, as buyer or seller.</>}
            </p>
            <dl className="kv">
              <dt>Price</dt><dd>{priceCry.toLocaleString()} CRY</dd>
              <dt>Minted</dt><dd>{supply ? `${supply.minted.toLocaleString()} / ${supply.available.toLocaleString()}` : "…"}</dd>
              <dt>Per wallet</dt><dd>Up to {limitPerWallet}</dd>
              {acct && <><dt>Your CRY</dt><dd>{acct.cry.toLocaleString()}</dd></>}
            </dl>
            {!w.publicKey ? (
              <NeedWallet />
            ) : (
              <button className="btn" disabled={!!busy || soldOut || short_ || paused} onClick={mint}>
                {paused ? "Minting opens soon" : soldOut ? "Sold out" : short_ ? `Need ${priceCry.toLocaleString()} CRY` : `Mint for ${priceCry.toLocaleString()} CRY`}
              </button>
            )}
            {busy && <p><b>{busy}</b></p>}
            <p className="hint">Which character you get is random. A small SOL bot tax applies only to invalid mint attempts.</p>
          </div>
          <div className="card">
            <h3>How the 0% fee works</h3>
            <ol className="steps">
              <li>Mint (or buy) an {name} NFT and keep it in this wallet.</li>
              <li>Register it here. It stays in your wallet; registering only records it.</li>
              <li>{perks ? <>After {dur(perks.activationDelay)}, every deal you accept or create pays {perks.holderFeeBps / 100}% fees.</> : "Holder fees turn on once the perk is enabled."}</li>
            </ol>
            <p className="hint">
              Sell or move the NFT and the perk ends. The new owner registers it and waits the same delay, so one NFT can't be
              passed around for free deals.
            </p>
          </div>
        </div>
        {w.publicKey && (
          <div className="card">
            <h3>Your NFTs</h3>
            {!status ? (
              <p className="muted">Loading…</p>
            ) : status.nfts.length === 0 ? (
              <p className="muted">No {name} NFTs in this wallet yet.</p>
            ) : (
              <div className="nft-grid">
                {status.nfts.map((n) => <NftCard key={n.asset} n={n} perks={perks} run={run} busy={busy} />)}
              </div>
            )}
          </div>
        )}
        <NftGallery />
      </div>
    </section>
  );
}
