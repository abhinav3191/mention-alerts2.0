// Server-side sources. Each takes (query, window) where window is "day" | "week" | "month",
// and returns raw results (see src/core.js for the shape and the shared mapping code).

import { settings } from "./db.js";
import { stripHtml, toIso, scale, hnSearchUrl, mapHn, serperBody, mapSerperNews, mapSerperWeb } from "./core.js";

// Kept here too so existing imports keep working.
export { parseDate, hnDays } from "./core.js";

const WHEN = { day: "when:1d", week: "when:7d", month: "when:30d" }; // Google News RSS
const BRAVE = { day: "pd", week: "pw", month: "pm" };
const REDDIT = { day: "day", week: "week", month: "month" };

const UA = "mention-alerts/0.1 (self-hosted monitoring)";

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

// Google results via Serper. `kind` is "search" (web) or "news".
async function serper(kind, q, win = "week") {
  const res = await fetch(`https://google.serper.dev/${kind}`, {
    method: "POST",
    headers: { "X-API-KEY": settings.get("SERPER_API_KEY"), "Content-Type": "application/json" },
    body: serperBody(q, win),
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 401 || res.status === 403) throw new Error("Serper rejected the API key: check it on the Settings page");
  if (!res.ok) throw new Error(`Serper ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (!(data[kind === "news" ? "news" : "organic"] || []).length) {
    // Not an error (a quiet week is possible), but make it visible in the log.
    console.warn(`  ? Serper ${kind} returned no results for: ${q}`);
  }
  return data;
}

export async function testSerperKey() {
  await serper("search", "test");
}

// Which sources run, for the dashboard.
export function sourceStatus() {
  const serperOn = Boolean(settings.get("SERPER_API_KEY"));
  const braveOn = Boolean(settings.get("BRAVE_API_KEY"));
  return [
    { name: "Hacker News", on: true, how: "free API" },
    { name: "News", on: true, how: serperOn ? "Google News via Serper" : "Google News RSS (free)" },
    { name: "Web", on: serperOn || braveOn, how: serperOn ? "Google via Serper" : braveOn ? "Brave Search" : "off: add a Serper key in Settings" },
    { name: "Reddit", on: false, how: "blocked without Reddit OAuth" },
  ];
}

// Sources that understand the full boolean query (quotes, OR, -exclude) and match
// against article text we never see. They get the whole query in one call and their
// results are trusted even when our headline/snippet doesn't contain the term.
export const ENGINE_SOURCES = new Set(["news", "web"]);

export const sources = {
  // Hacker News stories + comments, newest first. Free, no key.
  async hackernews(term, win = "week") {
    return mapHn(await getJson(hnSearchUrl(term, win)));
  },

  // Reddit posts. Unauthenticated JSON; Reddit currently blocks it (403).
  async reddit(term, win = "week") {
    const q = encodeURIComponent(term);
    const data = await getJson(`https://www.reddit.com/search.json?q=${q}&sort=new&limit=25&t=${REDDIT[win] ?? "week"}`);
    return data.data.children.map(({ data: p }) => ({
      source: "reddit",
      url: `https://www.reddit.com${p.permalink}`,
      title: `r/${p.subreddit}: ${p.title}`,
      text: `${p.title} ${p.selftext || ""}`,
      publishedAt: new Date(p.created_utc * 1000).toISOString(),
      engagement: scale(p.score + p.num_comments, 2000),
    }));
  },

  // News: Serper's Google News search when a Serper key is set, otherwise the free Google News RSS feed.
  async news(term, win = "week") {
    if (settings.get("SERPER_API_KEY")) return mapSerperNews(await serper("news", term, win));
    const q = encodeURIComponent(`${term} ${WHEN[win] ?? WHEN.week}`);
    const res = await fetch(`https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`, {
      headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const xml = await res.text();
    const tag = (item, name) => stripHtml((item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)) || [])[1]?.replace(/<!\[CDATA\[|\]\]>/g, ""));
    return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 30).map(([, item]) => ({
      source: "news",
      url: tag(item, "link"),
      title: tag(item, "title"),
      // "Headline - Publisher" → "Headline", so a brand's own blog doesn't count as a headline mention.
      headline: tag(item, "title").replace(/\s+-\s+[^-]+$/, ""),
      // The description just repeats the title + publisher; the headline is all the text RSS gives.
      text: tag(item, "title").replace(/\s+-\s+[^-]+$/, ""),
      publishedAt: toIso(tag(item, "pubDate")),
      engagement: 0.3,
      engineMatched: true, engine: "Google News",
    }));
  },

  // Web search: Serper (Google results) if its key is set, else Brave, else skipped.
  async web(term, win = "week") {
    if (settings.get("SERPER_API_KEY")) return mapSerperWeb(await serper("search", term, win));
    const braveKey = settings.get("BRAVE_API_KEY");
    if (!braveKey) return [];
    const q = encodeURIComponent(term);
    const data = await getJson(`https://api.search.brave.com/res/v1/web/search?q=${q}&freshness=${BRAVE[win] ?? "pw"}&count=20`, {
      Accept: "application/json", "X-Subscription-Token": braveKey,
    });
    return (data.web?.results || []).map((r) => ({
      source: "web",
      url: r.url,
      title: stripHtml(r.title),
      text: stripHtml(`${r.title} ${r.description || ""}`),
      publishedAt: r.page_age ? toIso(r.page_age) : null,
      engagement: 0.3,
      engineMatched: true, engine: "Brave",
    }));
  },
};
