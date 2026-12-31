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
  ["Lower fees", "Stake 25,000 CRY and your deals cost 1% instead of 2%."],
];

const CRY_MINT = "7WmUWY7yGo1QkWKPUtJNajdMG3AE9fraLpFWh4MoLjBF";
const CRY_POOL = "EPbS8c3ThYM6cFnYJ1WAewQijjZZsLpWaRrPcoqHEoWH";

function GetCry() {
  const [copied, setCopied] = useState(false);
  const copy = () => navigator.clipboard?.writeText(CRY_MINT).then(() => {
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  });
  return (
    <div className="get-cry">
      <div>
        <h3>Getting CRY</h3>
        <p>
          CRY trades against SOL in a public Raydium pool. Its liquidity is locked for good, so nobody, us included, can
          pull it.
        </p>
        <p className="small">
          Always check the address. The real CRY mint is
          <br />
          <button className="mint" onClick={copy} title="Copy the address">
            <span className="mono">{CRY_MINT}</span> {copied ? "Copied" : "Copy"}
          </button>
        </p>
        <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
          <a className="btn" href={`https://raydium.io/swap/?inputMint=sol&outputMint=${CRY_MINT}`} target="_blank" rel="noopener noreferrer">
            Swap on Raydium
          </a>
          <a className="btn ghost" href={`https://dexscreener.com/solana/${CRY_POOL}`} target="_blank" rel="noopener noreferrer">
            Full chart
          </a>
        </div>
        <p className="small muted">
          Get only what you need for a bond, a reviewer stake or the fee discount. The price moves, and this isn't
          investment advice.
        </p>
      </div>
      <div className="chart">
        <iframe
          title="CRY/SOL price chart"
          src={`https://dexscreener.com/solana/${CRY_POOL}?embed=1&theme=light&info=0&trades=0`}
          loading="lazy"
        />
      </div>
    </div>
  );
}

const FAQ = [
  ["What is Cry Escrow?",
    "A way to get paid safely for work agreed in the DMs. The buyer locks USDC before any work starts, and the seller gets it once the work is delivered. Nobody has to trust the other side to pay or to deliver."],
  ["Who holds the money during a deal?",
    <>The Cry Escrow program on Solana holds it, in an account that only the deal's rules can pay out. We can't move it. The code can be upgraded, but only by our 2-of-3 multisig and only after a public 24-hour wait. Details are on the <a href="/legal/governance.html">governance page</a>.</>],
  ["What does it cost?",
    "2% of the payment, taken from the seller's payout when the deal completes. It's 1% if the buyer or the seller has 25,000 CRY or more staked. You also pay Solana network fees, plus a small SOL deposit for the deal's accounts that you get back when the deal is closed. Opening a dispute costs 15 USDC and an appeal costs 40 USDC. That money pays the reviewers, so you don't get it back even if you win."],
  ["What do I need?",
    "A Solana wallet (Phantom, Solflare or Backpack), USDC for the payment and a little SOL for fees. If the deal has a bond, the seller also needs that much CRY."],
  ["How big can a deal be?", "From 10 to 5,000 USDC."],
  ["What if the seller never delivers?",
    "If the deadline passes with no delivery, the buyer gets a full refund plus half of the seller's CRY bond."],
  ["What if the buyer disappears after I deliver?",
    "You get paid anyway. When the review window ends (the buyer picks 1 to 30 days), the payment releases to you automatically."],
  ["Can the buyer cancel?",
    "Only before the seller accepts. The buyer then gets a full refund. Once the seller accepts, the deal can only end through delivery, the deadline or a dispute."],
  ["What's the CRY bond?",
    "The buyer chooses an amount of CRY that the seller locks when accepting. It shows the seller is serious. The seller gets it back when the deal ends, unless they don't deliver or lose a dispute. Then half of it goes to the buyer."],
  ["When can I open a dispute?",
    "After the seller marks the work as delivered and before the review window ends. Either side can open one. Before delivery the deadline rule covers you, and after release the deal is final."],
  ["Who decides disputes?",
    "Three reviewers drawn at random from a pool of people who staked CRY. The draw uses Switchboard randomness, and neither party can be drawn. Each one votes for the seller or the buyer, and the majority decides. A tie, for example when a reviewer doesn't vote, splits the payment 50/50. The losing side can appeal once, to five different reviewers. If a panel can't be drawn within 3 days, the deal splits 50/50 and the fee is refunded."],
  ["How long does a dispute take?",
    "Reviewers are usually drawn within minutes. They have up to 1 day to cast sealed votes and 1 day to reveal them. After that, the losing side has 2 days to appeal. Most disputes finish within about 4 days."],
  ["How are posts checked?",
    "For X and YouTube posts, our verifier can sign a report showing the post is up and what it contains. The report goes on the deal page, so reviewers can see it if there's a dispute. For other links, reviewers check them by hand."],
  ["How do I become a reviewer?",
    "Stake at least 10,000 CRY on the Review page and join the pool. You can be drawn one day later. Reviewers who vote with the majority share the dispute fee and the CRY taken from reviewers who voted against it or didn't vote (1,000 CRY each). It's paid work for deciding cases, not passive income."],
  ["Has it been audited?",
    "The code is public, and OtterSec has verified that the deployed program matches it. It hasn't had an independent security audit yet. Only lock what you can afford to lose."],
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
          <GetCry />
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

      <section id="faq">
        <div className="wrap">
          <h2>Questions</h2>
          <div className="faq">
            {FAQ.map(([q, a]) => (
              <details key={q}>
                <summary>{q}</summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
