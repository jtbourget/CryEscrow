// Everybody Cries generator: picks unique trait combinations per character from layers/<character>/trait_manifest.json,
// composites the full-canvas PNG layers in folder order, and writes Metaplex-standard metadata.
//
//   node generate.js            full run into out/  (images/<n>.jpg, thumbs/<n>.jpg, metadata/<n>.json, rarity.csv, preview.html)
//   node generate.js --dry      pick traits and report rarity only, no images
//   node generate.js --sample 24  render the first 24 and a contact sheet, for a quick look
//
// Deterministic: the same config.json (seed, supply, weights, rules) always gives the same collection.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import sharp from "sharp";

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const LAYERS = path.join(ROOT, "layers");
const OUT = path.join(ROOT, "out");
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const sampleIdx = args.indexOf("--sample");
const sample = sampleIdx >= 0 ? Number(args[sampleIdx + 1] || 24) : 0;

// Seeded PRNG (sha256 counter mode) so runs are reproducible.
function rng(seed) {
  let counter = 0;
  return () => {
    const h = crypto.createHash("sha256").update(`${seed}:${counter++}`).digest();
    return h.readUInt32BE(0) / 2 ** 32;
  };
}
const rand = rng(cfg.seed);

function pick(choices, category) {
  const w = cfg.weights[category] || {};
  const total = choices.reduce((s, c) => s + (w[c.name] ?? 10), 0);
  let r = rand() * total;
  for (const c of choices) {
    r -= w[c.name] ?? 10;
    if (r < 0) return c;
  }
  return choices[choices.length - 1];
}

function breaksRule(traits) {
  return (cfg.rules || []).some((rule) => {
    const hit = (cond) => Object.entries(cond).every(([cat, names]) => names.includes(traits[cat]));
    return hit(rule.if) && hit(rule.not);
  });
}

const characters = Object.keys(cfg.supply);
const manifests = Object.fromEntries(
  characters.map((ch) => {
    const file = path.join(LAYERS, ch, "trait_manifest.json");
    if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const layer of m.layer_order)
      for (const c of layer.choices)
        if (!fs.existsSync(path.join(LAYERS, ch, c.file))) throw new Error(`${ch}: missing layer ${c.file}`);
    return [ch, m];
  }),
);

// 1. Pick traits. Uniqueness is over the visible traits (base is fixed per character, so the character stands in for it).
const seen = new Set();
const items = [];
for (const ch of characters) {
  const layers = manifests[ch].layer_order;
  let made = 0;
  let tries = 0;
  while (made < cfg.supply[ch]) {
    if (++tries > cfg.supply[ch] * 200) throw new Error(`${ch}: can't find enough unique combinations; loosen rules or lower supply`);
    const chosen = layers.map((l) => ({ category: l.category, choice: pick(l.choices, l.category) }));
    const traits = Object.fromEntries(chosen.map((c) => [c.category, c.choice.name]));
    if (breaksRule(traits)) continue;
    const key = ch + "|" + chosen.filter((c) => c.category !== "base").map((c) => c.choice.name).join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ character: ch, chosen, traits });
    made++;
  }
}

// Shuffle across characters so mint order doesn't reveal the character (Fisher-Yates, seeded).
for (let i = items.length - 1; i > 0; i--) {
  const j = Math.floor(rand() * (i + 1));
  [items[i], items[j]] = [items[j], items[i]];
}

// 2. Rarity: per-trait frequency across the whole collection; score = sum of 1/frequency (common "rarity score" method).
const freq = {};
const count = (k) => (freq[k] = (freq[k] || 0) + 1);
for (const it of items) {
  count(`Character:${it.character}`);
  for (const [cat, name] of Object.entries(it.traits)) if (cat !== "base") count(`${cat}:${name}`);
}
const N = items.length;
items.forEach((it, i) => {
  it.n = i;
  it.score = N / freq[`Character:${it.character}`];
  for (const [cat, name] of Object.entries(it.traits)) if (cat !== "base") it.score += N / freq[`${cat}:${name}`];
});
const ranked = [...items].sort((a, b) => b.score - a.score);
ranked.forEach((it, r) => (it.rank = r + 1));

const titleCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);
function metadata(it) {
  const attributes = [{ trait_type: "Character", value: it.character }];
  for (const [cat, name] of Object.entries(it.traits)) {
    if (cat === "base") continue;
    attributes.push({ trait_type: cat === "backgrounds" ? "Background" : cat === "accessories" ? "Accessory" : titleCase(cat), value: name });
  }
  return {
    name: `${cfg.name} #${it.n + 1}`,
    symbol: cfg.symbol,
    description: cfg.description,
    image: `${it.n}.jpg`,
    external_url: cfg.externalUrl,
    attributes,
    properties: { files: [{ uri: `${it.n}.jpg`, type: "image/jpeg" }], category: "image" },
  };
}

async function render(it, file, thumb) {
  const dir = path.join(LAYERS, it.character);
  const [bg, ...rest] = it.chosen.map((c) => path.join(dir, c.choice.file));
  const flat = await sharp(bg).composite(rest.map((input) => ({ input, left: 0, top: 0 }))).png().toBuffer();
  await sharp(flat).jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4" }).toFile(file);
  await sharp(flat).resize(256, 256).jpeg({ quality: 82, mozjpeg: true }).toFile(thumb);
}

// 3. Write.
fs.mkdirSync(OUT, { recursive: true });
const csv = ["n,rank,score,character," + manifests[characters[0]].layer_order.map((l) => l.category).filter((c) => c !== "base").join(",")];
for (const it of items)
  csv.push([it.n, it.rank, it.score.toFixed(2), it.character, ...Object.entries(it.traits).filter(([c]) => c !== "base").map(([, v]) => v)].map((v) => `"${v}"`).join(","));
fs.writeFileSync(path.join(OUT, "rarity.csv"), csv.join("\n") + "\n");

const summary = {
  total: N,
  traits: Object.fromEntries(Object.entries(freq).sort().map(([k, v]) => [k, `${v} (${((100 * v) / N).toFixed(1)}%)`])),
  rarest: ranked.slice(0, 10).map((it) => ({ n: it.n, character: it.character, ...it.traits })),
};
fs.writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(summary, null, 2));
console.log(`picked ${N} unique items: ${characters.map((c) => `${c} ${cfg.supply[c]}`).join(", ")}`);
console.log(`wrote ${path.join(OUT, "rarity.csv")} and summary.json`);
if (dry) process.exit(0);

const imgDir = path.join(OUT, "images");
const metaDir = path.join(OUT, "metadata");
fs.mkdirSync(imgDir, { recursive: true });
fs.mkdirSync(metaDir, { recursive: true });
const thumbDir = path.join(OUT, "thumbs");
fs.mkdirSync(thumbDir, { recursive: true });
const todo = sample ? items.slice(0, sample) : items;
const CONCURRENCY = 4;
let done = 0;
for (let i = 0; i < todo.length; i += CONCURRENCY) {
  await Promise.all(
    todo.slice(i, i + CONCURRENCY).map(async (it) => {
      await render(it, path.join(imgDir, `${it.n}.jpg`), path.join(thumbDir, `${it.n}.jpg`));
      fs.writeFileSync(path.join(metaDir, `${it.n}.json`), JSON.stringify(metadata(it), null, 2));
    }),
  );
  done = Math.min(i + CONCURRENCY, todo.length);
  if (done % 100 < CONCURRENCY || done === todo.length) console.log(`rendered ${done}/${todo.length}`);
}

// Collection cover (Metaplex Core collection asset).
fs.writeFileSync(
  path.join(OUT, "collection.json"),
  JSON.stringify({ name: cfg.name, symbol: cfg.symbol, description: cfg.description, image: "collection.jpg", external_url: cfg.externalUrl, properties: { files: [{ uri: "collection.jpg", type: "image/jpeg" }], category: "image" } }, null, 2),
);
fs.copyFileSync(path.join(imgDir, `${ranked.find((it) => todo.includes(it)).n}.jpg`), path.join(OUT, "collection.jpg"));
writePreview(todo);

if (sample) {
  const cols = 6;
  const cell = 256;
  const rows = Math.ceil(todo.length / cols);
  const tiles = await Promise.all(
    todo.map(async (it, i) => ({
      input: await sharp(path.join(imgDir, `${it.n}.jpg`)).resize(cell, cell).toBuffer(),
      left: (i % cols) * cell,
      top: Math.floor(i / cols) * cell,
    })),
  );
  await sharp({ create: { width: cols * cell, height: rows * cell, channels: 3, background: "#000" } })
    .composite(tiles)
    .png()
    .toFile(path.join(OUT, "contact-sheet.png"));
  console.log(`contact sheet: ${path.join(OUT, "contact-sheet.png")}`);
}

// Local gallery: out/preview.html, opened straight from disk (data is inlined, images are relative paths).
function writePreview(list) {
  const cats = manifests[characters[0]].layer_order.map((l) => l.category).filter((c) => c !== "base");
  const label = { backgrounds: "Background", accessories: "Accessory" };
  const pct = (k) => ((100 * freq[k]) / N).toFixed(1);
  const data = list.map((it) => ({
    n: it.n, rank: it.rank, score: +it.score.toFixed(1), c: it.character,
    t: cats.map((cat) => it.traits[cat]),
  }));
  const options = {
    Character: characters.map((c) => [c, pct(`Character:${c}`)]),
    ...Object.fromEntries(cats.map((cat) => [label[cat] || titleCase(cat),
      [...new Set(items.map((it) => it.traits[cat]))].sort().map((v) => [v, pct(`${cat}:${v}`)])])),
  };
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${cfg.name}: preview</title>
<style>
:root{--blue:#1e90f0;--ink:#0a0a0a;--paper:#f4f8fc;--muted:#5a6b7d}
*{box-sizing:border-box}body{margin:0;font:15px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--paper);color:var(--ink)}
header{background:var(--blue);padding:28px 24px 22px}
h1{margin:0;font:900 clamp(30px,5vw,52px)/1 "Cooper Black","Arial Rounded MT Bold",system-ui,sans-serif;letter-spacing:-.01em}
header p{margin:8px 0 0;font-weight:600}
.bar{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:12px 24px;background:#fff;border-bottom:2px solid var(--ink)}
select,input,button{font:inherit;padding:7px 10px;border:2px solid var(--ink);border-radius:10px;background:#fff;color:var(--ink)}
input{width:110px}button{cursor:pointer;font-weight:700}
.count{margin-left:auto;font-weight:700}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:14px;padding:20px 24px 60px}
.card{background:#fff;border:2px solid var(--ink);border-radius:14px;overflow:hidden;cursor:pointer;transition:transform .12s}
.card:hover,.card:focus-visible{transform:translateY(-3px);outline:none;box-shadow:4px 4px 0 var(--ink)}
.card img{display:block;width:100%;aspect-ratio:1;background:#ddd}
.card div{display:flex;justify-content:space-between;padding:6px 9px;font-weight:700;font-size:13px}
.card span{color:var(--muted);font-weight:600}
dialog{border:3px solid var(--ink);border-radius:18px;padding:0;max-width:min(940px,96vw);width:100%}
dialog::backdrop{background:rgba(10,10,10,.6)}
.big{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr)}
.big img{width:100%;display:block}
.info{padding:22px}.info h2{margin:0 0 4px;font-size:24px}.info .rk{color:var(--muted);font-weight:700;margin:0 0 14px}
table{width:100%;border-collapse:collapse}td{padding:7px 0;border-top:1px solid #dde5ee}td:last-child{text-align:right;color:var(--muted)}
td b{display:block;font-size:12px;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.04em}
.close{position:absolute;top:10px;right:10px;background:var(--blue)}
@media (max-width:700px){.big{grid-template-columns:1fr}}
</style></head><body>
<header><h1>${cfg.name}</h1><p>${N.toLocaleString()} NFTs · ${characters.length} characters · preview of the generated collection</p></header>
<div class="bar" id="bar"></div>
<main class="grid" id="grid"></main>
<dialog id="dlg"><button class="close" onclick="dlg.close()" aria-label="Close">✕</button><div class="big" id="big"></div></dialog>
<script>
const DATA=${JSON.stringify(data)};
const OPTS=${JSON.stringify(options)};
const KEYS=Object.keys(OPTS);
const val=(d,i)=>i===0?d.c:d.t[i-1];
const pct=(k,v)=>OPTS[k].find(o=>o[0]===v)[1];
const bar=document.getElementById("bar"),grid=document.getElementById("grid"),big=document.getElementById("big");
const sels=KEYS.map((k,i)=>{const s=document.createElement("select");s.setAttribute("aria-label",k);
  s.innerHTML='<option value="">'+k+': all</option>'+OPTS[k].map(([v,p])=>'<option>'+v+'</option>').join("");
  s.onchange=draw;bar.append(s);return s;});
const sort=document.createElement("select");sort.setAttribute("aria-label","Sort");
sort.innerHTML='<option value="rank">Rarest first</option><option value="n">By number</option>';sort.onchange=draw;bar.append(sort);
const find=document.createElement("input");find.type="number";find.min=1;find.max=DATA.length;find.placeholder="Go to #";
find.onchange=()=>{const d=DATA.find(x=>x.n===find.value-1);if(d)open(d)};bar.append(find);
const reset=document.createElement("button");reset.textContent="Reset";reset.onclick=()=>{sels.forEach(s=>s.value="");draw()};bar.append(reset);
const count=document.createElement("span");count.className="count";bar.append(count);
let shown=[],limit=0;
function draw(){
  shown=DATA.filter(d=>sels.every((s,i)=>!s.value||val(d,i)===s.value));
  shown.sort(sort.value==="rank"?(a,b)=>a.rank-b.rank:(a,b)=>a.n-b.n);
  count.textContent=shown.length.toLocaleString()+" shown";grid.innerHTML="";limit=0;more();
}
function more(){
  const frag=document.createDocumentFragment();
  for(const d of shown.slice(limit,limit+120)){
    const c=document.createElement("div");c.className="card";c.tabIndex=0;
    c.innerHTML='<img loading="lazy" src="thumbs/'+d.n+'.jpg" alt="'+d.c+' #'+(d.n+1)+'"><div>#'+(d.n+1)+'<span>Rank '+d.rank+'</span></div>';
    c.onclick=()=>open(d);c.onkeydown=e=>{if(e.key==="Enter")open(d)};frag.append(c);
  }
  limit+=120;grid.append(frag);
}
addEventListener("scroll",()=>{if(innerHeight+scrollY>document.body.offsetHeight-800&&limit<shown.length)more()});
function open(d){
  big.innerHTML='<img src="images/'+d.n+'.jpg" alt="'+d.c+' #'+(d.n+1)+'"><div class="info"><h2>${cfg.name} #'+(d.n+1)+'</h2><p class="rk">Rank '+d.rank+' of '+DATA.length+' · score '+d.score+'</p><table>'+
    KEYS.map((k,i)=>'<tr><td><b>'+k+'</b>'+val(d,i)+'</td><td>'+pct(k,val(d,i))+'%</td></tr>').join("")+'</table></div>';
  dlg.showModal();
}
draw();
</script></body></html>`;
  fs.writeFileSync(path.join(OUT, "preview.html"), html);
  console.log(`preview: ${path.join(OUT, "preview.html")}`);
}
