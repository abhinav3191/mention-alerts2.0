// Shared, browser-safe logic: used by the server app (src/checker.js, src/sources.js)
// and the single-page web app (web/app.js). No Node APIs, no storage, no network calls.
import { matches, positiveTerms, positiveValues, negativeTerms, termMatches, toEngineQuery, withoutSiteExclusions, isExcludedUrl } from "./query.js";
import { WINDOWS } from "./schedule.js";

export const MAX_TERMS = 4;

// ---------- text helpers ----------

const NAMED = { quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", amp: "&" };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
    e[0] === "#"
      ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : NAMED[e.toLowerCase()] ?? m);

// Decode first: RSS descriptions carry entity-escaped HTML like "&lt;a href=...&gt;".
export const stripHtml = (s = "") =>
  decode(decode(s).replace(/<[^>]*>/g, " ")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

export const toIso = (s) => { const d = new Date(s); return isNaN(d) ? null : d.toISOString(); };

// Serper returns dates like "3 hours ago", "2 days ago" or "Dec 10, 2026".
export function parseDate(s, now = Date.now()) {
  if (!s) return null;
  const rel = String(s).match(/(\d+)\s*(second|minute|min|hour|day|week|month)s?\s+ago/i);
  if (rel) {
    const unit = { second: 1e3, minute: 6e4, min: 6e4, hour: 3.6e6, day: 864e5, week: 6048e5, month: 2592e6 }[rel[2].toLowerCase()];
    return new Date(now - Number(rel[1]) * unit).toISOString();
  }
  return toIso(s);
}

export const scale = (n, max) => Math.min(1, Math.log10(1 + Math.max(0, n || 0)) / Math.log10(1 + max));

export function normalizeUrl(raw) {
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref$|ref_src|mc_)/i.test(k)) u.searchParams.delete(k);
    }
    u.hostname = u.hostname.replace(/^www\./, "");
    return u.toString().replace(/\/$/, "");
  } catch {
    return raw;
  }
}

// ---------- search windows ----------

export const TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m" }; // Google / Serper
// HN is slow-moving, so it always looks back at least a week (repeats are deduplicated).
export const hnDays = (win) => Math.max(WINDOWS[win]?.days ?? 7, 7);
// Results dated before the search window (plus a day of slack) are ignored; undated web pages are kept.
export const maxAgeDays = (win) => Math.max(WINDOWS[win]?.days ?? 7, 7) + 1;

// ---------- source response mapping ----------
// Raw result shape: { source, url, title, headline?, text, publishedAt, engagement, engineMatched?, engine?, threadId? }

export function hnSearchUrl(term, win, now = Date.now()) {
  const q = encodeURIComponent(term.replace(/"/g, ""));
  const since = Math.floor(now / 1000) - hnDays(win) * 86400;
  // typoTolerance=false: otherwise "semrush" also matches "sampling", "stakeholder", ...
  // Time-limited: otherwise a rarely-discussed brand returns posts from years ago.
  return `https://hn.algolia.com/api/v1/search_by_date?query=${q}&tags=(story,comment)&hitsPerPage=40&typoTolerance=false&numericFilters=${encodeURIComponent(`created_at_i>${since}`)}`;
}

export function mapHn(data) {
  return (data.hits || [])
    .filter((h) => (h.comment_text || h.title) && !h._tags?.includes("dead"))
    .map((h) => {
      const isComment = Boolean(h.comment_text);
      return {
        source: "hackernews",
        url: `https://news.ycombinator.com/item?id=${h.objectID}`,
        title: isComment ? `Comment in: ${h.story_title || "HN thread"}` : h.title,
        // Only the item's own words: a comment shouldn't match because of its thread's title.
        text: stripHtml(isComment ? h.comment_text : [h.title, h.story_text].filter(Boolean).join(" ")),
        publishedAt: h.created_at,
        engagement: isComment ? 0.15 : scale(h.points ?? 0, 500),
        threadId: isComment ? h.story_id : null,
      };
    });
}

// Serper request body. 10 results (Serper's default): free accounts refuse num > 10
// together with operators like OR, quotes, -exclude or site: ("Query pattern not allowed").
export const serperBody = (q, win) => JSON.stringify({ q, tbs: TBS[win] ?? TBS.week });

export function mapSerperNews(data) {
  return (data.news || []).map((r) => ({
    source: "news",
    url: r.link,
    title: `${stripHtml(r.title)}${r.source ? ` - ${r.source}` : ""}`,
    headline: stripHtml(r.title),
    text: stripHtml(`${r.title} ${r.snippet || ""}`),
    publishedAt: parseDate(r.date),
    engagement: 0.3,
    engineMatched: true, engine: "Google News via Serper",
  }));
}

export function mapSerperWeb(data) {
  return (data.organic || []).map((r) => ({
    source: "web",
    url: r.link,
    title: stripHtml(r.title),
    text: stripHtml(`${r.title} ${r.snippet || ""}`),
    publishedAt: parseDate(r.date),
    engagement: 0.3,
    engineMatched: true, engine: "Google via Serper",
  }));
}

// ---------- the pipeline ----------

// Which searches to run. Engines (news, web) get the whole query once; keyword sources get
// one call per term. Google News returns nothing when a query has -site:, so news searches without it.
export function planSearches(ast, sourceNames, engineNames) {
  const terms = positiveTerms(ast).slice(0, MAX_TERMS);
  const engineQuery = toEngineQuery(ast);
  const newsQuery = toEngineQuery(withoutSiteExclusions(ast));
  return sourceNames.flatMap((name) =>
    (engineNames.has(name) ? [name === "news" ? newsQuery : engineQuery] : terms).map((q) => ({ name, q })));
}

const ageHours = (publishedAt, now) => (publishedAt ? (now - new Date(publishedAt).getTime()) / 3.6e6 : null);

// Priority answers "should I look at this today?":
//   high   = the brand is the subject (named in the headline) AND it's fresh (<24h) or getting traction
//   medium = the brand is the subject, or a passing mention that's getting traction
//   low    = passing mention
// `score` (0..1) only orders mentions within a priority.
export function scoreMention(ast, r, { inTitle }, now = Date.now()) {
  const age = ageHours(r.publishedAt, now);
  const recency = age === null ? 0.3 : Math.max(0, Math.min(1, 1 - age / (24 * 7)));
  const engagement = r.engagement ?? 0;
  const score = Math.round((0.45 * engagement + 0.35 * recency + 0.2 * (inTitle ? 1 : 0)) * 100) / 100;
  const traction = engagement >= 0.5;
  const fresh = age !== null && age <= 24;
  const priority = inTitle && (fresh || traction) ? "high" : inTitle || traction ? "medium" : "low";
  return { score, priority };
}

// ~300 characters around the first place the alert matches, so you can see the mention in context.
export function excerpt(text, ast, width = 300) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= width) return clean;
  let at = -1;
  for (const v of positiveValues(ast)) {
    const i = clean.toLowerCase().indexOf(v);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) return clean.slice(0, width) + "…";
  const start = Math.max(0, at - Math.floor(width / 3));
  const end = Math.min(clean.length, start + width);
  return (start > 0 ? "…" : "") + clean.slice(start, end) + (end < clean.length ? "…" : "");
}

// Several matching comments in one HN thread become one mention ("+N more").
export function collapseThreads(results) {
  const byThread = new Map();
  const out = [];
  for (const r of results) {
    if (!r.threadId) { out.push(r); continue; }
    const first = byThread.get(r.threadId);
    if (first) { first.extra = (first.extra || 0) + 1; continue; }
    const copy = { ...r };
    byThread.set(r.threadId, copy);
    out.push(copy);
  }
  for (const r of byThread.values()) if (r.extra) r.title += ` (+${r.extra} more comment${r.extra > 1 ? "s" : ""})`;
  return out;
}

// Raw results from all sources → scored mentions ready to store.
// Dedupes by normalized URL, applies -site: and the age limit, keeps matches
// (or engine matches we can't verify, unless an excluded term is visible), merges HN threads, scores.
export function processResults(ast, raw, win, now = Date.now()) {
  const excluded = negativeTerms(ast);
  const seen = new Map();
  for (const r of raw) {
    if (!r.url) continue;
    const url = normalizeUrl(r.url);
    if (!seen.has(url)) seen.set(url, { ...r, url });
  }

  const kept = [];
  for (const r of seen.values()) {
    if (isExcludedUrl(ast, r.url)) continue;
    if (r.publishedAt && now - new Date(r.publishedAt).getTime() > maxAgeDays(win) * 864e5) continue;
    const text = `${r.headline ?? r.title} ${r.text}`;
    const local = matches(ast, text);
    const trusted = !local && r.engineMatched && !excluded.some((v) => termMatches(text, v));
    if (local || trusted) kept.push({ ...r, bodyOnly: trusted });
  }

  const mentions = collapseThreads(kept).map((r) => {
    // Comments' titles are their thread's, so only stories / articles can name the brand in the headline.
    const inTitle = !r.bodyOnly && !r.threadId && matches(ast, r.headline ?? r.title);
    const { score, priority } = scoreMention(ast, r, { inTitle }, now);
    const snippet = r.bodyOnly
      ? `Mentioned in the article text, not the headline (matched by ${r.engine || r.source}).`
      : excerpt(r.text, ast);
    return { source: r.source, url: r.url, title: r.title, snippet, publishedAt: r.publishedAt, score, priority };
  });
  return { resultCount: seen.size, matchedCount: kept.length, mentions };
}

// ---------- HTML ----------

export const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Only http(s) links go into emails and pages.
export const safeUrl = (u) => (/^https?:\/\//i.test(u) ? u : "#");

const PRIORITY_COLORS = { high: "#c0392b", medium: "#d68910", low: "#7f8c8d" };

// Digest as a standalone HTML page / email body. Items need { title, url, source, published_at|publishedAt, snippet, priority }.
export function renderDigestHtml(alert, items) {
  const groups = ["high", "medium", "low"].map((p) => [p, items.filter((m) => m.priority === p)]).filter(([, l]) => l.length);
  const body = groups.map(([p, list]) => `
    <h3 style="color:${PRIORITY_COLORS[p]};text-transform:uppercase;font-size:13px;margin:24px 0 8px">${p} priority (${list.length})</h3>
    ${list.map((m) => {
      const date = m.published_at || m.publishedAt;
      return `
      <div style="margin:0 0 14px">
        <a href="${esc(safeUrl(m.url))}" style="font-weight:600;color:#1a5fb4">${esc(m.title || m.url)}</a>
        <div style="font-size:12px;color:#666">${esc(m.source)}${date ? " · " + esc(date.slice(0, 10)) : ""}</div>
        <div style="font-size:14px;color:#333">${esc((m.snippet || "").slice(0, 220))}</div>
      </div>`;
    }).join("")}`).join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(alert.name)} mentions</title></head><body style="font-family:system-ui,sans-serif;max-width:640px;margin:auto;padding:16px">
    <h2 style="margin:0">${items.length} new mention${items.length === 1 ? "" : "s"}: ${esc(alert.name)}</h2>
    <div style="color:#666;font-size:13px">Query: <code>${esc(alert.query)}</code></div>${body}
  </body></html>`;
}
