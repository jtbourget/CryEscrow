import { useState } from "react";
import { money } from "../ui.jsx";

const STEPS = [
  ["Lock it", "The buyer makes a deal link with price, deadline and deliverables, then locks USDC in escrow."],
  ["Deliver it", "The seller accepts, posts a small CRY bond, and submits proof of delivery."],
  ["Release it", "The buyer approves. If they vanish, payment auto-releases after the review window."],
  ["Settle it", "Disagree? Randomly drawn, staked reviewers look at the evidence and decide. One appeal allowed."],
];

const TOKEN = [
  ["Seller bond", "Sellers stake CRY to show they're serious. Ghost the deal and half of it goes to the buyer."],
  ["Reviewer stake", "Reviewers stake to get drawn onto panels, earn dispute fees for honest votes, and get slashed for outlier or missing votes."],
  ["Lower fees", "Stake 1,000 CRY and your deals cost 1% instead of 2%."],
];

const RISKS = [
  ["Legal", "Holding other people's money can trigger money-transmission rules. Get legal advice before real funds touch this."],
  ["Security", "The escrow program needs a professional audit before it holds real money. Reviewers are drawn with Switchboard randomness."],
  ["Bad rulings", "Reviewers could collude. Panels are drawn at random, non-parties only, and appeals go to 5 fresh reviewers."],
  ["Competition", "Crypto escrow isn't new. The edge: one niche (paid posts) and a deal link that takes under a minute."],
];

function Revenue() {
  const [deals, setDeals] = useState(1000);
  const [avg, setAvg] = useState(500);
  const [disputeRate, setDisputeRate] = useState(3);
  const fees = deals * avg * 0.02;
  const disputeCount = Math.round(deals * (disputeRate / 100));
  return (
    <div className="card">
      <h3>Revenue math</h3>
      <p className="muted small">2% of completed deals. Dispute fees pay the reviewers, not us.</p>
      <div className="grid g3" style={{ marginTop: 16 }}>
        <div className="field">
          <label htmlFor="rv-d">Deals / month</label>
          <input id="rv-d" type="number" min="0" value={deals} onChange={(e) => setDeals(+e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="rv-a">Average deal ($)</label>
          <input id="rv-a" type="number" min="0" value={avg} onChange={(e) => setAvg(+e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="rv-r">Disputed (%)</label>
          <input id="rv-r" type="number" min="0" max="100" value={disputeRate} onChange={(e) => setDisputeRate(+e.target.value)} />
        </div>
      </div>
      <div className="row" style={{ alignItems: "baseline", gap: 10 }}>
        <span className="stat">{money(fees)}</span>
        <span className="muted">/ month before costs · {disputeCount} disputes pay reviewers {money(disputeCount * 15)}</span>
      </div>
    </div>
  );
}

export default function Landing() {
  return (
    <>
      <section className="hero">
        <div className="wrap hero-grid">
          <div>
            <h1>
              <span className="small-line">Everybody</span>Cries
            </h1>
            <p className="tag">
              …when they get ghosted. <b>Lock the deal first.</b> Protected USDC deals for artists, devs, mods and
              influencers who get hired in the DMs.
            </p>
            <div className="row">
              <a className="btn" href="#/app/new">Create a deal link</a>
              <a className="btn ghost" href="#/app">See my deals</a>
            </div>
          </div>
          <div className="card hero-card" aria-label="Example deal">
            <div className="row">
              <span className="badge Delivered">Delivered</span>
              <span className="mono small">/deal/nova01</span>
            </div>
            <h3 style={{ marginTop: 14 }}>Launch thread for $NOVA</h3>
            <p className="muted small">X · @cryptoKat · 450 USDC locked</p>
            <ul className="checks">
              {[
                ["pass", "Went up on time"],
                ["pass", "#ad disclosure found"],
                ["pass", "Tags @novaxyz"],
                ["pending", "Stays up 7 days · 4.2 / 7"],
              ].map(([st, l]) => (
                <li key={l}>
                  <span className={`mark ${st}`}>{st === "pass" ? "✓" : "…"}</span>
                  <span>{l}</span>
                </li>
              ))}
            </ul>
            <p className="small" style={{ marginTop: 10 }}>
              <b>Auto-releases in 2d 19h</b> if nobody objects.
            </p>
          </div>
        </div>
      </section>

      <section>
        <div className="wrap">
          <h2>How it works</h2>
          <div className="grid g4">
            {STEPS.map(([t, d], i) => (
              <div className="card" key={t}>
                <div className="step-n">{i + 1}</div>
                <h3>{t}</h3>
                <p className="muted">{d}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section>
        <div className="wrap grid g2" style={{ alignItems: "center" }}>
          <div>
            <h2>Starting with paid posts</h2>
            <p>
              Influencer posts are the easiest work to verify. Software checks most of it, so few deals ever need a
              human:
            </p>
          </div>
          <div className="card">
            <ul className="checks">
              {[
                "Did the post go up before the deadline?",
                "Did it stay up for the agreed period?",
                "Does it include a paid-ad disclosure (#ad, #sponsored)?",
                "Does it tag what you paid for?",
              ].map((q) => (
                <li key={q}>
                  <span className="mark pass">✓</span>
                  <span>{q}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section>
        <div className="wrap">
          <h2>The token has a real job</h2>
          <p style={{ maxWidth: 640 }}>
            Payments stay in <b>USDC</b>, so nobody's paycheck swings with the token price. CRY is only for skin in the
            game.
          </p>
          <div className="grid g3" style={{ marginTop: 20 }}>
            {TOKEN.map(([t, d]) => (
              <div className="card ink" key={t}>
                <h3 style={{ color: "var(--blue)" }}>{t}</h3>
                <p className="muted">{d}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section>
        <div className="wrap grid g2">
          <div>
            <h2>Money from work, not trading</h2>
            <p>
              About 2% per completed deal. Opening a dispute costs 15 USDC, which pays the reviewers who settle it. 1,000 deals a month averaging $500 is $10,000 a
              month before costs.
            </p>
          </div>
          <Revenue />
        </div>
      </section>

      <section>
        <div className="wrap">
          <h2>What could go wrong</h2>
          <div className="grid g4">
            {RISKS.map(([t, d]) => (
              <div className="card blue" key={t}>
                <h3>{t}</h3>
                <p className="muted small">{d}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
