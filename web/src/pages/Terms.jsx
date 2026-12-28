// Plain-language risk disclosure. The legal Terms of Service and Privacy Policy live in
// web/public/legal/ (drafts until counsel signs off, docs/LAUNCH.md phase 0) and are linked via env.
const RISKS = [
  ["The program can fail", "The escrow is an on-chain Solana program. Bugs, even after an audit, could lock or lose funds. Only lock what you can afford to lose."],
  ["Nobody can reverse a transaction", "Payments settle on Solana. If a ruling goes against you after the appeal, there is no support desk that can undo it."],
  ["Reviewers can be wrong", "Disputes are decided by randomly drawn reviewers who stake CRY. Their votes are sealed, they lose stake for outlier votes, and you get one appeal to a fresh panel. They can still get it wrong."],
  ["Automatic checks are a guide, not a verdict", "The post verifier reads public platform data. Platforms change, APIs fail and posts can be edited. Reviewers see the checks, but the deal terms are what count."],
  ["Accounts cost a small SOL deposit", "Solana charges a refundable deposit (rent) to store each deal. The buyer pays it when creating the deal and gets it back when the paid-out deal is closed."],
  ["Deadlines are enforced by code", "If the seller misses the deadline, the buyer can take a refund and part of the seller's bond. If the buyer says nothing during the review window, the seller gets paid. Set realistic dates."],
  ["USDC is issued by Circle", "Circle can freeze accounts. Each side claims their own payout, so a frozen account on one side never blocks the other. Whatever is owed to you waits in the deal's vault until you claim it."],
  ["CRY is a utility token, not an investment", "It's used for bonds, reviewer stakes and fee discounts. Its price can go to zero. Your deal payments never depend on it."],
  ["What the operators can and can't do", "The operators can pause new deals, adjust fees within hard limits for future deals, and run the keeper that requests the random reviewer draw (anyone can do it if the keeper stops). Program upgrades go through a multisig with a delay. They cannot move escrowed funds, change a live deal's terms, or decide disputes."],
];

export default function Terms() {
  return (
    <section>
      <div className="wrap grid" style={{ gap: 22, maxWidth: 860 }}>
        <h2>Terms & risks</h2>
        <p>Read this before you lock a deal. It's the plain-English version; the legal terms govern.</p>
        {RISKS.map(([t, d]) => (
          <div className="card" key={t}>
            <h3>{t}</h3>
            <p className="muted">{d}</p>
          </div>
        ))}
        <div className="card blue">
          <p>
            <b>Legal terms:</b> {import.meta.env.VITE_TOS_URL ? <a href={import.meta.env.VITE_TOS_URL}>Terms of Service</a> : "Terms of Service"} ·{" "}
            {import.meta.env.VITE_PRIVACY_URL ? <a href={import.meta.env.VITE_PRIVACY_URL}>Privacy Policy</a> : "Privacy Policy"}
          </p>
          {!import.meta.env.VITE_TOS_URL && <p className="small muted">Not published yet: live deals stay disabled until they are.</p>}
        </div>
      </div>
    </section>
  );
}
