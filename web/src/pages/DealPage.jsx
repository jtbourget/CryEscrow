import { useState } from "react";
import * as E from "../engine.js";
import { verifyPost } from "../verify.js";
import { Badge, rel, useAction, useStore, useTick, usd, when } from "../ui.jsx";

const FINAL = ["Released", "Refunded", "Split", "Cancelled"];

export default function DealPage({ id }) {
  const s = useStore();
  useTick(15000);
  const d = s.deals[id];
  if (!d) {
    return (
      <section className="empty wrap">
        <h2>Deal not found</h2>
        <p>This demo keeps deals in your browser only.</p>
        <a className="btn" href="#/new">Create one</a>
      </section>
    );
  }
  const t = E.now();

  return (
    <section>
      <div className="wrap grid" style={{ gap: 26 }}>
        <div>
          <div className="row" style={{ marginBottom: 10 }}>
            <Badge status={d.status} />
            <span className="muted">
              {d.kind === "influencer" ? `Paid post · ${d.platform}` : "Custom work"} · created {when(d.createdAt)}
              {d.buildSeconds ? ` in ${d.buildSeconds}s` : ""}
            </span>
          </div>
          <h2 style={{ marginBottom: 8 }}>{d.title}</h2>
          <p style={{ fontSize: 22 }}>
            <b>{usd(d.amount)}</b> locked{d.sellerHandle ? ` for ${d.sellerHandle}` : " · open link"}
          </p>
        </div>

        <ShareLink id={d.id} />
        <Timeline d={d} />

        <div className="grid g2" style={{ alignItems: "start" }}>
          <div className="grid" style={{ gap: 22 }}>
            <Actions d={d} persona={s.persona} t={t} />
            {d.evidence && <Checks d={d} t={t} />}
            {d.rounds.map((r) => (
              <RoundCard key={r.n} d={d} r={r} persona={s.persona} t={t} />
            ))}
          </div>
          <div className="grid" style={{ gap: 22 }}>
            <Terms d={d} t={t} />
            <div className="card">
              <h3>Activity</h3>
              <ul className="log">
                {[...d.log].reverse().map((l, i) => (
                  <li key={i}>
                    <time>{when(l.at)}</time>
                    <span>{l.msg}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function ShareLink({ id }) {
  const act = useAction();
  const url = `${window.location.origin}${window.location.pathname}#/deal/${id}`;
  return (
    <div className="linkbox">
      <code>{url}</code>
      <button
        className="btn sm"
        onClick={() => act(() => navigator.clipboard.writeText(url), "Link copied. Paste it in the DM.")}
      >
        Copy link
      </button>
    </div>
  );
}

export function Timeline({ d }) {
  const disputed = d.rounds.length > 0;
  const steps = [
    ["Locked", true],
    ["Accepted", !!d.acceptedAt],
    ["Delivered", !!d.deliveredAt],
    ...(disputed ? [["Reviewed", d.rounds.some((r) => r.ruling)]] : []),
    [d.status === "Refunded" ? "Refunded" : d.status === "Split" ? "Split" : d.status === "Cancelled" ? "Cancelled" : "Paid", FINAL.includes(d.status)],
  ];
  const cur = steps.findIndex(([, done]) => !done);
  return (
    <div className="timeline" aria-label="Deal progress">
      {steps.map(([label, done], i) => (
        <div key={label} className={done ? "done" : i === cur ? "now" : ""}>
          {label}
        </div>
      ))}
    </div>
  );
}

function Terms({ d, t }) {
  return (
    <div className="card">
      <h3>Terms</h3>
      <p style={{ whiteSpace: "pre-wrap" }}>{d.requirements}</p>
      <dl className="kv small" style={{ marginTop: 14 }}>
        <dt>Deadline</dt>
        <dd>{when(d.deadline)} ({rel(d.deadline - t)})</dd>
        <dt>Review window</dt>
        <dd>{d.reviewWindow / E.DAY} days after delivery</dd>
        {d.kind === "influencer" && (
          <>
            {d.mustMention && (<><dt>Must tag</dt><dd>{d.mustMention}</dd></>)}
            <dt>Stays up</dt>
            <dd>{d.stayUpDays} days</dd>
            <dt>Disclosure</dt>
            <dd>{d.disclosure ? "Required (#ad / #sponsored)" : "Not required"}</dd>
          </>
        )}
        <dt>Seller bond</dt>
        <dd>{d.bond} CRY</dd>
        <dt>Settles in</dt>
        <dd>USDC</dd>
      </dl>
      {d.payout && (
        <div className="card ink" style={{ marginTop: 18, padding: 18 }}>
          <b style={{ color: "var(--blue)" }}>Settled</b>
          <dl className="kv small" style={{ marginTop: 8 }}>
            <dt>Seller got</dt><dd>{usd(d.payout.seller)}</dd>
            <dt>Buyer got</dt><dd>{usd(d.payout.buyer)}</dd>
            <dt>Protocol fee</dt><dd>{usd(d.payout.fee)}</dd>
            {d.payout.bondSlashed > 0 && (<><dt>Bond to buyer</dt><dd>{d.payout.bondSlashed} CRY</dd></>)}
          </dl>
        </div>
      )}
    </div>
  );
}

function Actions({ d, persona, t }) {
  const act = useAction();
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const [disputing, setDisputing] = useState(false);
  const s = useStore();

  const who = persona === "buyer" ? "buyer" : persona === "seller" ? "seller" : null;
  const reviewEnd = E.reviewEndsAt(d);

  let body;
  if (FINAL.includes(d.status)) {
    body = <p>This deal is closed. Nobody cried. 💧</p>;
  } else if (d.status === "Disputed") {
    body = <p>Under review by staked reviewers. Switch to <b>Reviewer</b> in the demo bar to vote.</p>;
  } else if (d.status === "Open") {
    body =
      who === "seller" ? (
        <>
          <p>Accepting locks your {d.bond} CRY bond. You get it back when the deal completes. You have {s.cry.seller} CRY.</p>
          <button className="btn" onClick={() => act(() => E.acceptDeal(d.id), "Accepted. Bond locked. Go make it.")}>
            Accept & lock bond
          </button>
        </>
      ) : who === "buyer" ? (
        <>
          <p>Waiting for the seller to accept. Changed your mind? Nobody's accepted, so you can pull the money back.</p>
          <button className="btn ghost" onClick={() => act(() => E.cancelDeal(d.id), "Cancelled. USDC returned.")}>
            Cancel & refund
          </button>
        </>
      ) : (
        <p className="muted">Waiting for the seller to accept.</p>
      );
  } else if (d.status === "Active") {
    const late = t > d.deadline;
    body = late ? (
      who === "buyer" ? (
        <>
          <p><b>The seller missed the deadline.</b> Take your USDC back, plus {E.PARAMS.bondSlashBps / 100}% of their bond.</p>
          <button className="btn" onClick={() => act(() => E.refundGhosted(d.id), "Refunded. Bond slashed.")}>
            Refund me
          </button>
        </>
      ) : (
        <p>Deadline passed without delivery. The buyer can now claim a refund.</p>
      )
    ) : who === "seller" ? (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          act(() => E.deliverDeal(d.id, { url, text }), "Delivered. The review clock is running.");
        }}
      >
        <p>Deliver {rel(d.deadline - t)}.</p>
        <div className="field">
          <label htmlFor="ev-url">{d.kind === "influencer" ? "Post link" : "Delivery link"}</label>
          <input id="ev-url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://x.com/you/status/…" />
        </div>
        {d.kind === "influencer" && (
          <div className="field">
            <label htmlFor="ev-text">Post text</label>
            <textarea id="ev-text" required value={text} onChange={(e) => setText(e.target.value)}
              placeholder={`gm. Big news from ${d.mustMention || "@project"} #ad`} />
            <p className="hint">In production this is pulled from the platform API, not typed.</p>
          </div>
        )}
        <button className="btn">Submit delivery</button>
      </form>
    ) : who === "buyer" ? (
      <>
        <p>The seller has until {when(d.deadline)} ({rel(d.deadline - t)}). Already happy? You can release early.</p>
        <button className="btn ghost" onClick={() => act(() => E.approveDeal(d.id), "Released. Seller paid.")}>
          Release early
        </button>
      </>
    ) : (
      <p className="muted">Seller is working on it.</p>
    );
  } else if (d.status === "Delivered") {
    const open = t < reviewEnd;
    body = (
      <>
        <p>
          {open
            ? `Review window closes ${rel(reviewEnd - t)}. If the buyer does nothing, payment releases automatically.`
            : "Review window closed with no dispute. Anyone can trigger the release."}
        </p>
        <div className="row">
          {who === "buyer" && (
            <button className="btn" onClick={() => act(() => E.approveDeal(d.id), "Released. Seller paid.")}>
              Approve & release
            </button>
          )}
          {!open && (
            <button className="btn" onClick={() => act(() => E.claimAfterReview(d.id), "Auto-released to seller.")}>
              Release now
            </button>
          )}
          {open && who && !disputing && (
            <button className="btn ghost" onClick={() => setDisputing(true)}>Dispute</button>
          )}
        </div>
        {disputing && open && who && (
          <form
            style={{ marginTop: 18 }}
            onSubmit={(e) => {
              e.preventDefault();
              act(() => E.openDispute(d.id, who, reason), "Dispute opened. 3 reviewers drawn.");
            }}
          >
            <div className="field">
              <label htmlFor="reason">What went wrong?</label>
              <textarea id="reason" required value={reason} onChange={(e) => setReason(e.target.value)} />
              <p className="hint">Costs {E.PARAMS.disputeFee} USDC, paid to reviewers who vote with the majority.</p>
            </div>
            <button className="btn danger">Open dispute</button>
          </form>
        )}
      </>
    );
  }

  return (
    <div className="card">
      <h3>{persona === "reviewer" ? "Status" : `You're the ${persona}`}</h3>
      {body}
    </div>
  );
}

function Checks({ d, t }) {
  const act = useAction();
  const v = verifyPost(d, t);
  if (d.kind !== "influencer") {
    return (
      <div className="card blue">
        <h3>Delivery</h3>
        <a href={d.evidence.url} target="_blank" rel="noreferrer">{d.evidence.url}</a>
        <p className="hint">Custom work is reviewed by the buyer. Disputes go to reviewers.</p>
      </div>
    );
  }
  const verdict = v.failed.length
    ? "Checks failed. A human should look at this."
    : v.pending.length
      ? "Looking good so far. Still watching."
      : "All checks pass. No human needed.";
  return (
    <div className="card blue">
      <h3>Automatic checks</h3>
      <p><b>{verdict}</b></p>
      <ul className="checks">
        {v.checks.map((c) => (
          <li key={c.id}>
            <span className={`mark ${c.state}`}>{c.state === "pass" ? "✓" : c.state === "fail" ? "✕" : "…"}</span>
            <span>
              <b>{c.label}</b>
              <br />
              <span className="small muted">{c.detail}</span>
            </span>
          </li>
        ))}
      </ul>
      {d.evidence.text && (
        <blockquote className="small" style={{ margin: "14px 0 0", padding: 12, background: "#fff", borderRadius: 12, border: "2px solid var(--ink)" }}>
          “{d.evidence.text}”
        </blockquote>
      )}
      {!d.evidence.removedAt && !FINAL.includes(d.status) && (
        <button className="btn ghost sm" style={{ marginTop: 14 }}
          onClick={() => act(() => E.simulateRemoval(d.id), "Simulated: the seller deleted the post")}>
          Demo: seller deletes post
        </button>
      )}
    </div>
  );
}

export function RoundCard({ d, r, persona, t }) {
  const act = useAction();
  const s = useStore();
  const voted = Object.keys(r.votes).length;
  const isCurrent = r === E.currentRound(d) && d.status === "Disputed";
  const loserSide =
    r.ruling === "Split" ? ["buyer", "seller"] : r.ruling === "Seller" ? ["buyer"] : r.ruling === "Buyer" ? ["seller"] : [];
  const canAppeal = isCurrent && r.ruling && r.n === 1 && t < r.appealEnd && loserSide.includes(persona);

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3 style={{ margin: 0 }}>{r.n === 1 ? "Review panel" : "Appeal panel"}</h3>
        <span className="badge">{r.ruling ? `Ruling: ${E.rulingLabel(r.ruling)}` : `${voted}/${r.jurors.length} voted`}</span>
      </div>
      <p className="small muted" style={{ marginTop: 8 }}>
        Opened by the {r.by}: “{r.reason}”
        {!r.ruling && ` · voting ends ${rel(r.voteEnd - t)}`}
      </p>
      {r.jurors.map((j) => {
        const v = r.votes[j];
        const rev = s.reviewers.find((x) => x.name === j);
        return (
          <div className="juror" key={j}>
            <span className="avatar">{j[0].toUpperCase()}</span>
            <span className="name">
              {j} <span className="muted small">· {rev.staked.toLocaleString()} CRY staked</span>
            </span>
            {r.ruling ? (
              <span className="small">
                {v ? E.rulingLabel(v) : "didn't vote"}
                {r.slashed?.includes(j) ? " · slashed" : v ? " · paid" : ""}
              </span>
            ) : v ? (
              <span className="small">voted ✓ <span className="muted">(hidden until tally)</span></span>
            ) : persona === "reviewer" && t < r.voteEnd ? (
              <span className="row" style={{ gap: 6 }}>
                <button className="btn sm" onClick={() => act(() => E.castVote(d.id, j, "Seller"), `${j}: pay seller`)}>Pay seller</button>
                <button className="btn sm ghost" onClick={() => act(() => E.castVote(d.id, j, "Buyer"), `${j}: refund buyer`)}>Refund buyer</button>
              </span>
            ) : (
              <span className="small muted">deciding…</span>
            )}
          </div>
        );
      })}
      {isCurrent && !r.ruling && persona === "reviewer" && (
        <p className="hint">Demo: you can vote as any panel member to try different outcomes.</p>
      )}
      <div className="row" style={{ marginTop: 16 }}>
        {isCurrent && E.canTally(d) && (
          <button className="btn" onClick={() => act(() => E.tally(d.id), "Votes counted.")}>Count votes</button>
        )}
        {canAppeal && (
          <button className="btn ghost" onClick={() => act(() => E.appeal(d.id, persona, "I disagree with the panel."), "Appeal filed. 5 fresh reviewers.")}>
            Appeal ({E.PARAMS.appealFee} USDC)
          </button>
        )}
        {isCurrent && r.ruling && r.n === 1 && t >= r.appealEnd && (
          <button className="btn" onClick={() => act(() => E.finalize(d.id), "Ruling executed.")}>Execute ruling</button>
        )}
      </div>
      {isCurrent && r.ruling && r.n === 1 && t < r.appealEnd && (
        <p className="hint" style={{ marginTop: 10 }}>
          Appeal window closes {rel(r.appealEnd - t)}. The losing side can appeal once to 5 fresh reviewers.
        </p>
      )}
    </div>
  );
}
