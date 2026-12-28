// Read a post from its platform. Returns:
//   { supported: true, live, text, postedAt, author }  when the platform API answered
//   { supported: false, live }                         when only an HTTP liveness check is possible
// Never throws for "post not found": that's { live: false }.

export function parsePostUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.replace(/^www\.|^mobile\./, "");
  if (host === "x.com" || host === "twitter.com") {
    const m = u.pathname.match(/^\/([^/]+)\/status\/(\d+)/);
    return m ? { platform: "x", id: m[2], handle: m[1] } : { platform: "web", url: u.href };
  }
  if (host === "youtube.com" || host === "youtu.be" || host === "m.youtube.com") {
    const id =
      host === "youtu.be" ? u.pathname.slice(1) : u.searchParams.get("v") || u.pathname.match(/^\/(?:shorts|live)\/([\w-]+)/)?.[1];
    return id ? { platform: "youtube", id } : { platform: "web", url: u.href };
  }
  return { platform: "web", url: u.href };
}

async function fromX(id, { X_BEARER_TOKEN }, fetchImpl) {
  const r = await fetchImpl(
    `https://api.x.com/2/tweets/${id}?tweet.fields=created_at,text,note_tweet&expansions=author_id&user.fields=username`,
    { headers: { authorization: `Bearer ${X_BEARER_TOKEN}` } }
  );
  if (r.status === 404) return { supported: true, live: false };
  if (!r.ok) throw new Error(`X API ${r.status}`);
  const j = await r.json();
  if (!j.data) return { supported: true, live: false }; // deleted / protected
  return {
    supported: true,
    live: true,
    text: j.data.note_tweet?.text || j.data.text,
    postedAt: Date.parse(j.data.created_at),
    author: j.includes?.users?.[0]?.username ? "@" + j.includes.users[0].username : null,
  };
}

async function fromYouTube(id, { YOUTUBE_API_KEY }, fetchImpl) {
  const r = await fetchImpl(`https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id=${encodeURIComponent(id)}&key=${YOUTUBE_API_KEY}`);
  if (!r.ok) throw new Error(`YouTube API ${r.status}`);
  const j = await r.json();
  const v = j.items?.[0];
  if (!v || v.status?.privacyStatus === "private") return { supported: true, live: false };
  return {
    supported: true,
    live: true,
    text: `${v.snippet.title}\n${v.snippet.description}`,
    postedAt: Date.parse(v.snippet.publishedAt),
    author: v.snippet.channelTitle,
  };
}

async function liveness(url, fetchImpl) {
  try {
    const r = await fetchImpl(url, { method: "GET", redirect: "follow", headers: { "user-agent": "CryEscrowVerifier/1.0" } });
    return { supported: false, live: r.status < 400 };
  } catch {
    return { supported: false, live: false };
  }
}

export async function fetchPost(url, env, fetchImpl = fetch) {
  const p = parsePostUrl(url);
  if (!p) return { supported: false, live: false, invalid: true };
  if (p.platform === "x" && env.X_BEARER_TOKEN) return fromX(p.id, env, fetchImpl);
  if (p.platform === "youtube" && env.YOUTUBE_API_KEY) return fromYouTube(p.id, env, fetchImpl);
  // TikTok / Instagram official APIs need app review; until then it's liveness only + human review.
  return liveness(p.url || url, fetchImpl);
}
