import { loadSamples, listDeals, now, PARAMS, stakeForDiscount, feeBpsFor } from "../engine.js";
import { Badge, rel, useAction, useStore, usd } from "../ui.jsx";

export default function Deals() {
  const s = useStore();
  const act = useAction();
  const deals = listDeals();
  const t = now();
  const discounted = feeBpsFor() < PARAMS.feeBps;

  return (
    <section>
      <div className="wrap grid" style={{ gap: 26 }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>My deals</h2>
          <a className="btn" href="#/new">New deal link</a>
        </div>

        <div className="grid g3">
          <div className="card">
            <div className="muted small">Locked in escrow</div>
            <div className="stat">
              {usd(deals.filter((d) => ["Open", "Active", "Delivered", "Disputed"].includes(d.status)).reduce((a, d) => a + d.amount, 0))}
            </div>
          </div>
          <div className="card">
            <div className="muted small">Your fee</div>
            <div className="stat">{feeBpsFor() / 100}%</div>
            {!discounted && (
              <button className="btn sm" style={{ marginTop: 12 }}
                onClick={() => act(() => stakeForDiscount(s.persona === "seller" ? "seller" : "buyer", PARAMS.discountThreshold), "Staked 1,000 CRY. Fees are now 1%.")}>
                Stake 1,000 CRY → 1%
              </button>
            )}
          </div>
          <div className="card">
            <div className="muted small">Protocol fees earned</div>
            <div className="stat">{usd(s.protocolUsdc)}</div>
          </div>
        </div>

        <div className="card">
          {deals.length === 0 ? (
            <div className="empty">
              <h3>No deals yet</h3>
              <p className="muted">Lock your first deal or load a few samples to click around.</p>
              <div className="row" style={{ justifyContent: "center" }}>
                <a className="btn" href="#/new">Create a deal</a>
                <button className="btn ghost" onClick={loadSamples}>Load samples</button>
              </div>
            </div>
          ) : (
            deals.map((d) => (
              <a className="deal-row" key={d.id} href={`#/deal/${d.id}`}>
                <span>
                  <b className="t">{d.title}</b>
                  <br />
                  <span className="small muted">
                    {d.kind === "influencer" ? d.platform : "Custom"} · {d.sellerHandle || "open link"} · deadline {rel(d.deadline - t)}
                  </span>
                </span>
                <b>{usd(d.amount)}</b>
                <Badge status={d.status} />
              </a>
            ))
          )}
        </div>
      </div>
    </section>
  );
}
