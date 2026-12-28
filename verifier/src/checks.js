// Turns what we read from the platform into the same checks the app shows.
import { verifyPost } from "../../web/src/verify.js";

/**
 * @param deal  { deadline, deliveredAt, disclosure, mustMention, stayUpDays, sellerHandle } (ms timestamps)
 * @param obs   accumulated observations { url, firstSeen, postedAt, text, supported, removedAt, author }
 */
export function buildReport(deal, obs, now) {
  const evidence = {
    url: obs.url,
    text: obs.text || "",
    postedAt: obs.postedAt ?? deal.deliveredAt,
    removedAt: obs.removedAt ?? null,
  };
  const { checks } = verifyPost({ ...deal, evidence }, now);

  // Without the platform API we can't read the text: don't claim a fail, ask a human.
  if (!obs.supported) {
    for (const c of checks) {
      if (c.id === "disclosure" || c.id === "mention") {
        c.state = "pending";
        c.detail = "Couldn't read the post text automatically. Reviewers should check by hand.";
      }
      if (c.id === "ontime") c.detail = "Using delivery time (platform timestamp unavailable)";
    }
  }
  if (obs.author && deal.sellerHandle && obs.author.toLowerCase() !== deal.sellerHandle.toLowerCase()) {
    checks.push({ id: "author", label: `Posted by ${deal.sellerHandle}`, state: "fail", detail: `Post is by ${obs.author}` });
  } else if (obs.author && deal.sellerHandle) {
    checks.push({ id: "author", label: `Posted by ${deal.sellerHandle}`, state: "pass", detail: obs.author });
  }

  const failed = checks.filter((c) => c.state === "fail");
  const pending = checks.filter((c) => c.state === "pending");
  const summary = failed.length
    ? "Checks failed. A human should look at this."
    : pending.length
      ? "Looking good so far. Still watching."
      : "All checks pass.";
  return { checks, summary, failed: failed.length, pending: pending.length };
}
