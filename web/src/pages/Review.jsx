import { listDeals, now, PARAMS, withdrawReviewerFees } from "../engine.js";
import { useAction, useStore, usd } from "../ui.jsx";
import { RoundCard } from "./DealPage.jsx";

export default function Review() {
  const s = useStore();
  const act = useAction();
  const t = now();
  const open = listDeals().filter((d) => d.status === "Disputed");

  return (
    <section>
      <div className="wrap grid" style={{ gap: 26 }}>
        <div>
          <h2>Reviewer desk</h2>
          <p style={{ maxWidth: 700 }}>
            Reviewers stake at least {PARAMS.minReviewerStake.toLocaleString()} CRY to be drawn at random onto panels.
            Vote with the majority and you split the dispute fee plus the stake slashed from outliers and no-shows
            ({PARAMS.jurorSlash} CRY each).
          </p>
        </div>

        {s.persona !== "reviewer" && (
          <div className="card blue">
            Switch to <b>Reviewer</b> in the black demo bar to cast votes.
          </div>
        )}

        {open.length === 0 ? (
          <div className="card empty">
            <h3>No open disputes</h3>
            <p className="muted">Most paid-post deals never need a human. Load samples to see one.</p>
          </div>
        ) : (
          open.map((d) => (
            <div key={d.id} className="grid" style={{ gap: 10 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <a href={`#/deal/${d.id}`}><b>{d.title}</b></a>
                <span>{usd(d.amount)} at stake</span>
              </div>
              <div className="grid g2" style={{ alignItems: "start" }}>
                <div className="card blue">
                  <h3>Evidence</h3>
                  <p className="small"><b>Terms:</b> {d.requirements}</p>
                  {d.mustMention && <p className="small"><b>Must tag:</b> {d.mustMention}</p>}
                  {d.disclosure && <p className="small"><b>Disclosure:</b> required</p>}
                  {d.evidence && (
                    <>
                      <p className="small"><b>Delivered:</b> <a href={d.evidence.url} target="_blank" rel="noreferrer">{d.evidence.url}</a></p>
                      {d.evidence.text && <p className="small"><b>Post:</b> “{d.evidence.text}”</p>}
                    </>
                  )}
                </div>
                <RoundCard d={d} r={d.rounds[d.rounds.length - 1]} persona={s.persona} t={t} />
              </div>
            </div>
          ))
        )}

        <div className="card">
          <h3>Reviewer pool</h3>
          {s.reviewers.map((r) => (
            <div className="juror" key={r.name}>
              <span className="avatar">{r.name[0].toUpperCase()}</span>
              <span className="name">{r.name}</span>
              <span className="small">{r.staked.toLocaleString()} CRY staked</span>
              <span className="small">{r.active} active</span>
              <span className="small">{usd(r.owed)} earned</span>
              {r.staked < PARAMS.minReviewerStake && <span className="badge Disputed">below min</span>}
              {r.owed > 0 && (
                <button className="btn sm ghost" onClick={() => act(() => withdrawReviewerFees(r.name), "Fees withdrawn")}>
                  Withdraw
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
