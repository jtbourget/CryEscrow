// Builds the public gallery for the website from the generated art and the mainnet upload:
//   web/public/nft/gallery.json   traits, rarity rank and Arweave image of every item
//   web/public/nft/thumbs/<n>.jpg 256px previews (served with the site; full size loads from Arweave)
//
//   node gallery.js [--state mainnet-beta]
//
// Image URIs are matched to items by content and cached in deployments/<state>-images.json.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const OUT = path.join(ROOT, "out");
const WEB = path.join(ROOT, "..", "web", "public", "nft");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i === -1 ? d : process.argv[i + 1]; };
const stateName = arg("state", "mainnet-beta");
const state = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", `${stateName}.json`), "utf8"));
const count = state.count;
if (!count || Object.keys(state.uris ?? {}).length < count) throw new Error(`${stateName}: upload isn't complete`);

// ---- image URIs, matched to items by content
// The uploader doesn't return URIs in the order files are sent, so never trust position: download every uploaded
// image (found through the uploaded metadata) and identify it by sha256 against out/images.
const cacheFile = path.join(ROOT, "deployments", `${stateName}-images.json`);
let images = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")) : {};
if (Object.keys(images).length !== count) {
  const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
  const local = {};
  for (let n = 0; n < count; n++) local[sha(fs.readFileSync(path.join(OUT, "images", `${n}.jpg`)))] = n;
  const get = async (u, json) => {
    for (let a = 0; ; a++) {
      try { const r = await fetch(u); if (!r.ok) throw new Error(`HTTP ${r.status}`); return json ? r.json() : Buffer.from(await r.arrayBuffer()); }
      catch (e) { if (a >= 5) throw new Error(`${u}: ${e.message}`); await new Promise((res) => setTimeout(res, 1000 * 2 ** a)); }
    }
  };
  images = {};
  const metaUris = Object.values(state.uris);
  for (let i = 0; i < metaUris.length; i += 24) {
    const metas = await Promise.all(metaUris.slice(i, i + 24).map((u) => get(u, true)));
    const bufs = await Promise.all(metas.map((m) => get(m.image)));
    bufs.forEach((b, j) => {
      const n = local[sha(b)];
      if (n === undefined) throw new Error(`${metas[j].image} matches no local image`);
      images[n] = metas[j].image;
    });
    if (i % 480 === 0) console.log(`  ${Object.keys(images).length}/${count}`);
  }
  if (Object.keys(images).length !== count) throw new Error(`only ${Object.keys(images).length} of ${count} images identified`);
  fs.writeFileSync(cacheFile, JSON.stringify(images) + "\n");
}

// ---- traits and rarity
const rank = {};
const csv = fs.readFileSync(path.join(OUT, "rarity.csv"), "utf8").trim().split(/\r?\n/).slice(1);
for (const line of csv) {
  const [n, r] = line.split(",").map((c) => c.replace(/^"|"$/g, ""));
  rank[n] = Number(r);
}
const traitNames = [];
const values = {}; // trait -> [value…]
const items = [];
for (let n = 0; n < count; n++) {
  const m = JSON.parse(fs.readFileSync(path.join(OUT, "metadata", `${n}.json`), "utf8"));
  const row = [];
  for (const { trait_type: t, value: v } of m.attributes) {
    if (!values[t]) { values[t] = []; traitNames.push(t); }
    let k = values[t].indexOf(v);
    if (k === -1) k = values[t].push(v) - 1;
    row[traitNames.indexOf(t)] = k;
  }
  if (!rank[n]) throw new Error(`no rarity rank for item ${n}`);
  items.push([rank[n], ...row]);
}

const prefix = images[0].replace(/[^/]+$/, "");
if (!Object.values(images).every((u) => u.startsWith(prefix))) throw new Error("image URIs don't share a prefix");
const counts = traitNames.map((t, ti) => values[t].map((_, vi) => items.filter((it) => it[ti + 1] === vi).length));
const gallery = {
  name: "Everybody Cries",
  count,
  imagePrefix: prefix,
  traits: traitNames.map((t, i) => ({ name: t, values: values[t], counts: counts[i] })),
  // items[n] = [rarity rank, value index per trait…]; image = imagePrefix + images[n]
  items,
  images: [...Array(count).keys()].map((n) => images[n].slice(prefix.length)),
};
fs.mkdirSync(path.join(WEB, "thumbs"), { recursive: true });
fs.writeFileSync(path.join(WEB, "gallery.json"), JSON.stringify(gallery));
let copied = 0;
for (let n = 0; n < count; n++) {
  const src = path.join(OUT, "thumbs", `${n}.jpg`);
  const dst = path.join(WEB, "thumbs", `${n}.jpg`);
  if (!fs.existsSync(dst) || fs.statSync(dst).size !== fs.statSync(src).size) { fs.copyFileSync(src, dst); copied++; }
}
console.log(`wrote web/public/nft/gallery.json (${(fs.statSync(path.join(WEB, "gallery.json")).size / 1024).toFixed(0)} KB), copied ${copied} thumbnails`);
