// CRY supply figures for listings (Jupiter, CoinGecko, CoinMarketCap), served by Cloudflare Pages Functions:
//   /api/circulating-supply → {"circulatingSupply": 381000}   (the format Jupiter requires)
//   /api/total-supply       → {"totalSupply": 1000000000}
//   add ?format=text to either for a plain number (CoinGecko, CoinMarketCap)
// Circulating = total supply minus what the CRY LLC treasury (the Squads vault) holds.
// Minting is permanently disabled (no mint authority), so the total can only fall, through burns.
// Needs RPC_URL as a secret on the Pages project: an RPC key without a domain restriction. The public RPC
// blocks Cloudflare, and the site's own key only answers requests from cryescrow.com.

const CRY_MINT = "7WmUWY7yGo1QkWKPUtJNajdMG3AE9fraLpFWh4MoLjBF";
// token accounts held by the treasury vault 4phaHCxR9x3TMP58UwFFNycCszc1HJDUyKQ2R5yGYvA7
const EXCLUDED = ["Epdv5TMz4ASfVqjWmSEkUzTaKvGMEktQVxbyvYL4iWPK"];
const CACHE_SECONDS = 300;

async function rpc(url, method, params) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await r.json();
  if (!j.result) throw new Error(`${method}: ${JSON.stringify(j.error || j)}`);
  return j.result.value;
}

// token amounts as exact decimal strings: BigInt base units, then the decimal point
const units = (v) => BigInt(v.amount);
function decimal(n, decimals) {
  const s = n.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, -decimals), frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

export async function supply(rpcUrl) {
  const total = await rpc(rpcUrl, "getTokenSupply", [CRY_MINT]);
  let excluded = 0n;
  for (const acct of EXCLUDED) excluded += units(await rpc(rpcUrl, "getTokenAccountBalance", [acct]));
  return {
    total: decimal(units(total), total.decimals),
    circulating: decimal(units(total) - excluded, total.decimals),
  };
}

export async function respond(request, env, which) {
  const cache = caches.default;
  const url = new URL(request.url);
  const text = url.searchParams.get("format") === "text";
  const key = new Request(`${url.origin}/api/${which}${text ? "?format=text" : ""}`);
  const hit = await cache.match(key);
  if (hit) return hit;
  let res;
  try {
    const s = await supply(env.RPC_URL || "https://api.mainnet-beta.solana.com");
    const [field, value] = which === "total-supply" ? ["totalSupply", s.total] : ["circulatingSupply", s.circulating];
    res = new Response(text ? value : JSON.stringify({ [field]: Number(value) }), {
      headers: {
        "Content-Type": text ? "text/plain; charset=utf-8" : "application/json",
        "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
        "Access-Control-Allow-Origin": "*",
      },
    });
    await cache.put(key, res.clone());
  } catch (e) {
    console.error("supply:", e.message);
    res = new Response(JSON.stringify({ error: "supply unavailable" }), {
      status: 502,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  return res;
}
