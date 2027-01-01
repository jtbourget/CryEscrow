import React, { useEffect, useMemo, useState } from "react";

// The whole Everybody Cries collection, browsable before minting. Data and 256px thumbnails are served with
// the site (built by nft/gallery.js); the full-size image loads from Arweave when an item is opened.
const PAGE = 60;
const SORTS = { number: "Number", rare: "Rarest first", common: "Most common first" };

export default function NftGallery() {
  const [g, setG] = useState(null);
  const [err, setErr] = useState(false);
  const [filters, setFilters] = useState({}); // trait index -> value index
  const [sort, setSort] = useState("number");
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [open, setOpen] = useState(null);

  useEffect(() => {
    fetch("/nft/gallery.json").then((r) => (r.ok ? r.json() : Promise.reject())).then(setG).catch(() => setErr(true));
  }, []);
  useEffect(() => setShown(PAGE), [filters, sort, search]);
  useEffect(() => {
    if (open === null) return;
    const onKey = (e) => e.key === "Escape" && setOpen(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const list = useMemo(() => {
    if (!g) return [];
    const num = Number(search.replace(/[^0-9]/g, ""));
    let ids = g.items.map((_, n) => n).filter((n) => {
      if (search.trim() && n + 1 !== num) return false;
      return Object.entries(filters).every(([t, v]) => g.items[n][Number(t) + 1] === v);
    });
    if (sort === "rare") ids.sort((a, b) => g.items[a][0] - g.items[b][0]);
    if (sort === "common") ids.sort((a, b) => g.items[b][0] - g.items[a][0]);
    return ids;
  }, [g, filters, sort, search]);

  if (err) return null;
  if (!g) return <div className="card"><h3>The collection</h3><p className="muted">Loading…</p></div>;

  const setFilter = (t, v) => setFilters((f) => {
    const next = { ...f };
    if (v === null || v === undefined || v === "") delete next[t]; else next[t] = Number(v);
    return next;
  });
  const pct = (c) => `${((c / g.count) * 100).toFixed(c / g.count < 0.1 ? 1 : 0)}%`;
  const [character, ...others] = g.traits;

  return (
    <div className="card gallery">
      <div className="gallery-head">
        <h3 style={{ margin: 0 }}>The collection</h3>
        <span className="muted small">All {g.count.toLocaleString()}. Which one you mint is random.</span>
      </div>

      <div className="chips" role="group" aria-label={character.name}>
        <button className={`chip ${filters[0] === undefined ? "on" : ""}`} onClick={() => setFilter(0, null)}>All</button>
        {character.values.map((v, i) => (
          <button key={v} className={`chip ${filters[0] === i ? "on" : ""}`} onClick={() => setFilter(0, filters[0] === i ? null : i)}>
            {v} <span className="muted">{character.counts[i]}</span>
          </button>
        ))}
      </div>

      <div className="gallery-filters">
        {others.map((t, k) => (
          <label key={t.name}>
            <span className="small"><b>{t.name}</b></span>
            <select value={filters[k + 1] ?? ""} onChange={(e) => setFilter(k + 1, e.target.value)}>
              <option value="">Any</option>
              {t.values.map((v, i) => <option key={v} value={i}>{v} ({pct(t.counts[i])})</option>)}
            </select>
          </label>
        ))}
        <label>
          <span className="small"><b>Sort</b></span>
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            {Object.entries(SORTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>
          <span className="small"><b>Number</b></span>
          <input inputMode="numeric" placeholder="#" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
      </div>

      <p className="small muted" aria-live="polite">
        {list.length.toLocaleString()} {list.length === 1 ? "match" : "matches"}
        {(Object.keys(filters).length > 0 || search) && <> · <button className="link" onClick={() => { setFilters({}); setSearch(""); }}>Clear filters</button></>}
      </p>

      <div className="nft-grid gallery-grid">
        {list.slice(0, shown).map((n) => (
          <button key={n} className="nft gallery-item" onClick={() => setOpen(n)} aria-label={`${g.name} #${n + 1}`}>
            <img src={`/nft/thumbs/${n}.jpg`} alt="" loading="lazy" width="256" height="256" />
            <span className="nft-body">
              <b>#{n + 1}</b>
              <span className="muted small">{character.values[g.items[n][1]]} · Rank {g.items[n][0].toLocaleString()}</span>
            </span>
          </button>
        ))}
      </div>
      {shown < list.length && (
        <p style={{ textAlign: "center" }}>
          <button className="btn ghost sm" onClick={() => setShown((s) => s + PAGE * 2)}>Show more</button>
        </p>
      )}

      {open !== null && (
        <div className="modal" role="dialog" aria-modal="true" aria-label={`${g.name} #${open + 1}`} onClick={() => setOpen(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <img
              src={g.imagePrefix + g.images[open]}
              alt={`${g.name} #${open + 1}`}
              style={{ backgroundImage: `url(/nft/thumbs/${open}.jpg)`, backgroundSize: "cover" }}
            />
            <div className="modal-body">
              <div className="gallery-head">
                <h3 style={{ margin: 0 }}>{g.name} #{open + 1}</h3>
                <button className="btn ghost sm" onClick={() => setOpen(null)} autoFocus>Close</button>
              </div>
              <p className="small">Rarity rank <b>{g.items[open][0].toLocaleString()}</b> of {g.count.toLocaleString()}</p>
              <dl className="kv">
                {g.traits.map((t, k) => {
                  const v = g.items[open][k + 1];
                  return (
                    <React.Fragment key={t.name}>
                      <dt>{t.name}</dt>
                      <dd>{t.values[v]} <span className="muted small">{pct(t.counts[v])}</span></dd>
                    </React.Fragment>
                  );
                })}
              </dl>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
