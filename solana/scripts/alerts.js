// Telegram alerts for disputes, sent by the keeper. Optional: does nothing unless
// TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set.
//
//   TELEGRAM_BOT_TOKEN   from @BotFather
//   TELEGRAM_CHAT_ID     the reviewers' group (a negative number, e.g. -1001234567890)
//   SITE_URL             default https://cryescrow.com
//
// The group message never names the drawn reviewers (so panels can't easily coordinate).
// Drawn reviewers get a private message instead if their wallet is listed in
// data/reviewer-telegram.json as { "<wallet address>": "<telegram chat id>" }; each reviewer
// must have pressed Start on the bot once for that to work.
//
// Sent alerts are remembered in data/keeper-alerts.json so a restart doesn't repeat them.
// On the very first run, everything already on-chain is marked as seen without sending.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { enumName, rel } from "./lib.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const GROUP = process.env.TELEGRAM_CHAT_ID || "";
const SITE = (process.env.SITE_URL || "https://cryescrow.com").replace(/\/$/, "");
const STATE_FILE = rel("data", "keeper-alerts.json");
const DM_FILE = rel("data", "reviewer-telegram.json");
const REMIND_BEFORE = 6 * 3600; // seconds before the commit deadline

export const alertsEnabled = Boolean(TOKEN && GROUP);

let sent = null; // Set of alert keys
let seeding = false;

function load() {
  if (sent) return;
  seeding = !existsSync(STATE_FILE);
  try {
    sent = new Set(seeding ? [] : JSON.parse(readFileSync(STATE_FILE, "utf8")));
  } catch {
    sent = new Set();
  }
}

function save() {
  try {
    mkdirSync(rel("data"), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify([...sent]));
  } catch (e) {
    console.log(new Date().toISOString(), `alerts: can't save ${STATE_FILE}: ${e.message}`);
  }
}

function dmChats() {
  try {
    return existsSync(DM_FILE) ? JSON.parse(readFileSync(DM_FILE, "utf8")) : {};
  } catch {
    return {};
  }
}

async function telegram(chat, text) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
  });
  if (!res.ok) throw new Error(`Telegram ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

const short = (k) => `${k.slice(0, 4)}…${k.slice(-4)}`;
const at = (t) =>
  new Date(Number(t) * 1000).toLocaleString("en-US", {
    timeZone: "UTC", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }) + " UTC";

/** Send once per key: to the group, plus private messages to `jurors` (wallet strings). */
async function once(key, groupText, jurors = [], dmText = "") {
  if (sent.has(key)) return;
  if (seeding) {
    sent.add(key);
    return;
  }
  await telegram(GROUP, groupText);
  if (dmText && jurors.length) {
    const chats = dmChats();
    for (const j of jurors) {
      if (!chats[j]) continue;
      await telegram(chats[j], dmText).catch((e) =>
        console.log(new Date().toISOString(), `alerts: DM to ${short(j)} failed: ${e.message}`)
      );
    }
  }
  sent.add(key);
  save();
  console.log(new Date().toISOString(), `alert sent: ${key}`);
}

/**
 * Check one dispute round and send whatever alerts are due.
 * dealKey: PublicKey, r: decoded Round account, now: chain time (seconds).
 */
export async function roundAlerts(dealKey, r, now) {
  if (!alertsEnabled) return;
  load();
  const id = dealKey.toBase58();
  const link = `${SITE}/#/app/deal/${id}`;
  const k = (what) => `${id}:${r.n}:${what}`;
  const label = r.n === 1 ? "Dispute" : "Appeal";
  const size = r.n === 1 ? 3 : 5;
  const jurors = r.jurors.slice(0, r.jurorCount).map((j) => j.toBase58());

  await once(k("opened"), `⚖️ ${label} opened on deal ${short(id)}. Drawing ${size} reviewers now.\n${link}`);

  if (!r.seated) return;
  const commitEnd = Number(r.commitEnd);
  const revealEnd = Number(r.revealEnd);
  await once(
    k("seated"),
    `🎲 ${size} reviewers drawn for the ${label.toLowerCase()} on deal ${short(id)}. ` +
      `If you're one of them, it's under "Your cases" on the Review page.\n` +
      `Commit your sealed vote by ${at(commitEnd)}, then reveal it by ${at(revealEnd)}.\n` +
      `Missing either step costs stake.\n${link}`,
    jurors,
    `🎲 You've been drawn for the ${label.toLowerCase()} on deal ${short(id)}.\n` +
      `Commit your vote by ${at(commitEnd)}, then reveal it by ${at(revealEnd)}.\n${link}`
  );

  if (r.tallied) {
    await once(k("ruling"), `✅ ${label} on deal ${short(id)} decided: ${enumName(r.ruling)}.\n${link}`);
    return;
  }

  const zero = (c) => c.every((b) => b === 0);
  if (now < commitEnd && now >= commitEnd - REMIND_BEFORE && r.commits < r.jurorCount) {
    const missing = jurors.filter((_, i) => zero(r.commitments[i]));
    await once(
      k("commit-reminder"),
      `⏰ ${Math.max(1, Math.round((commitEnd - now) / 3600))}h left to commit votes on deal ${short(id)}: ` +
        `${missing.length} of ${r.jurorCount} still missing. Deadline ${at(commitEnd)}.\n${link}`,
      missing,
      `⏰ You haven't committed your vote on deal ${short(id)} yet. Deadline ${at(commitEnd)}.\n${link}`
    );
  }

  const revealedCount = r.sellerVotes + r.buyerVotes;
  // reveals open when the commit phase ends, or early once every reviewer has committed
  const revealOpen = now >= commitEnd || r.commits === r.jurorCount;
  if (revealOpen && now < revealEnd && revealedCount < r.commits) {
    const pending = jurors.filter((_, i) => !zero(r.commitments[i]) && enumName(r.votes[i]) === "none");
    await once(
      k("reveal-open"),
      `🔓 Reveals are open on deal ${short(id)}. Reviewers who voted: reveal your vote by ${at(revealEnd)}.\n${link}`,
      pending,
      `🔓 Reveal your vote on deal ${short(id)} now, by ${at(revealEnd)}. An unrevealed vote counts as missing.\n${link}`
    );
  }
}

/** Whether a settled deal's last round still owes its ruling alert (so the keeper fetches it). */
export function wantsRuling(dealKey, n) {
  if (!alertsEnabled) return false;
  load();
  return !sent.has(`${dealKey.toBase58()}:${n}:ruling`);
}

/** Call at the end of each keeper pass: ends first-run seeding and saves it. */
export function alertsPassDone() {
  if (!alertsEnabled || !sent) return;
  if (seeding) {
    seeding = false;
    save();
    console.log(new Date().toISOString(), `alerts: on, ${sent.size} existing event(s) marked as seen`);
  }
}
