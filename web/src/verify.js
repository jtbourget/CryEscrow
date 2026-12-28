// Automatic checks for paid influencer posts. In production these run off-chain
// (platform APIs + a scheduled liveness monitor) and post an attestation the
// contract can read; here they run against what the seller submitted.

const DAY = 24 * 60 * 60 * 1000;

export const DISCLOSURE_RE = /(^|\s)#(ad|ads|sponsored|spon|paid|paidpartnership|partner)\b|paid partnership|sponsored by|\bad:\s/i;

/**
 * @returns {{checks: {id, label, state: 'pass'|'fail'|'pending', detail}[], failed: [], pending: []}}
 */
export function verifyPost(deal, now) {
  const ev = deal.evidence;
  const checks = [];
  if (!ev) return { checks, failed: [], pending: [] };

  const urlOk = /^https?:\/\/\S+\.\S+/.test(ev.url || "");
  checks.push({
    id: "url",
    label: "Post link is valid",
    state: urlOk ? "pass" : "fail",
    detail: urlOk ? ev.url : "Missing or malformed link",
  });

  checks.push({
    id: "ontime",
    label: "Went up before the deadline",
    state: ev.postedAt <= deal.deadline ? "pass" : "fail",
    detail: new Date(ev.postedAt).toLocaleString(),
  });

  if (deal.disclosure) {
    const ok = DISCLOSURE_RE.test(ev.text || "");
    checks.push({
      id: "disclosure",
      label: "Includes a paid-ad disclosure",
      state: ok ? "pass" : "fail",
      detail: ok ? "Found #ad / #sponsored / paid partnership" : "No #ad, #sponsored or “paid partnership” found",
    });
  }

  if (deal.mustMention) {
    const ok = (ev.text || "").toLowerCase().includes(deal.mustMention.toLowerCase());
    checks.push({
      id: "mention",
      label: `Mentions ${deal.mustMention}`,
      state: ok ? "pass" : "fail",
      detail: ok ? "Found in post text" : "Not found in post text",
    });
  }

  if (deal.stayUpDays > 0) {
    const end = ev.removedAt ?? now;
    const upDays = (end - ev.postedAt) / DAY;
    const state = upDays >= deal.stayUpDays ? "pass" : ev.removedAt ? "fail" : "pending";
    checks.push({
      id: "stayup",
      label: `Stays up for ${deal.stayUpDays} days`,
      state,
      detail: ev.removedAt
        ? `Removed after ${upDays.toFixed(1)} days`
        : `Live for ${Math.min(upDays, deal.stayUpDays).toFixed(1)} / ${deal.stayUpDays} days`,
    });
  }

  return {
    checks,
    failed: checks.filter((c) => c.state === "fail"),
    pending: checks.filter((c) => c.state === "pending"),
  };
}
