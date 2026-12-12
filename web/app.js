// Mention Alerts: single-page version. Everything runs in the visitor's browser:
// alerts, mentions and the Serper key are kept in this browser's localStorage and
// searches go straight from the browser to Serper and Hacker News. No server, no email.
//
// Shares its query parser, scheduling and scoring with the server app (src/).
// `npm run build:web` inlines everything into one docs/index.html for static hosting.
import { parse } from "../src/query.js";
import { SCHEDULES, WINDOWS, windowFor, isDue, nextRunAt, scheduleLabel, isValidSchedule } from "../src/schedule.js";
import { planSearches, processResults, hnSearchUrl, mapHn, serperBody, mapSerperNews, mapSerperWeb, esc, safeUrl, renderDigestHtml } from "../src/core.js";

// ---------- storage (this browser only) ----------

const STORE_KEY = "mention-alerts:v1";
const MAX_MENTIONS_PER_ALERT = 500;

const blankState = () => ({ version: 1, nextId: 1, alerts: [], mentions: {}, settings: { serperKey: "" } });

function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && Array.isArray(s.alerts) && s.mentions && s.settings) return s;
  } catch { /* fall through */ }
  return blankState();
}

let state = loadState();

function saveState() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch {
    // Storage full: keep the newest mentions and try once more.
    for (const id of Object.keys(state.mentions)) state.mentions[id] = state.mentions[id].slice(0, 150);
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
    flash("This browser's storage was full, so only the newest 150 mentions per alert were kept. Export your data on the Settings page to keep a copy.", "err");
  }
}

const nowDb = () => new Date().toISOString().slice(0, 19).replace("T", " "); // same format schedule.js expects
const findAlert = (id) => state.alerts.find((a) => a.id === id);
const mentionsOf = (id) => (state.mentions[id] ||= []);
const serperKey = () => state.settings.serperKey || "";

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
const mentionDay = (m) => (m.publishedAt || m.foundAt.replace(" ", "T") + "Z").slice(0, 10);
function sortMentions(list) {
  list.sort((a, b) => mentionDay(b).localeCompare(mentionDay(a))
    || PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.score - a.score);
}

// ---------- sources (called directly from the browser) ----------

const ENGINE_NAMES = new Set(["news", "web"]);
const SOURCE_LABELS = { hackernews: "Hacker News", news: "News (Google via Serper)", web: "Web (Google via Serper)" };

async function fetchJson(url, options = {}, label = "source") {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new Error(e.name === "TimeoutError" ? `${label} took too long to answer` : `couldn't reach ${label} (offline, or blocked by a browser extension)`);
  }
  if (res.status === 401 || res.status === 403) throw new Error(`${label} rejected the API key: check it on the Settings page`);
  if (!res.ok) throw new Error(`${label} ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return res.json();
}

const serperSearch = (kind, q, win) => fetchJson(`https://google.serper.dev/${kind}`, {
  method: "POST",
  headers: { "X-API-KEY": serperKey(), "Content-Type": "application/json" },
  body: serperBody(q, win),
}, "Serper");

const webSources = {
  hackernews: async (q, win) => mapHn(await fetchJson(hnSearchUrl(q, win), {}, "Hacker News")),
  news: async (q, win) => mapSerperNews(await serperSearch("news", q, win)),
  web: async (q, win) => mapSerperWeb(await serperSearch("search", q, win)),
};

// News and web need a Serper key; Hacker News is free.
const activeSourceNames = () => (serperKey() ? ["hackernews", "news", "web"] : ["hackernews"]);

// ---------- checking ----------

async function runCheck(alert, requestedWindow = "auto") {
  const win = windowFor(alert, requestedWindow);
  const ast = parse(alert.query);
  const raw = [];
  const errors = [];
  await Promise.all(planSearches(ast, activeSourceNames(), ENGINE_NAMES).map(async ({ name, q }) => {
    try { raw.push(...await webSources[name](q, win)); }
    catch (e) { errors.push(`${SOURCE_LABELS[name]}: ${e.message}`); }
  }));

  const { mentions: found } = processResults(ast, raw, win);
  const list = mentionsOf(alert.id);
  const known = new Set(list.map((m) => m.url));
  const foundAt = nowDb();
  let added = 0;
  for (const m of found) {
    if (known.has(m.url)) continue;
    known.add(m.url);
    list.push({ ...m, foundAt, digested: false });
    added++;
  }
  sortMentions(list);
  if (list.length > MAX_MENTIONS_PER_ALERT) list.length = MAX_MENTIONS_PER_ALERT;
  alert.last_checked_at = foundAt;
  saveState();
  return { added, errors, window: win };
}

// Automatic alerts run when the page is opened and they're due.
async function runDueOnOpen() {
  const due = state.alerts.filter((a) => isDue(a));
  if (!due.length) return;
  flash(`Running ${due.length} automatic alert${due.length > 1 ? "s" : ""} that ${due.length > 1 ? "are" : "is"} due…`, "info");
  render();
  let added = 0;
  const problems = [];
  for (const a of due) {
    busy.add(a.id);
    render();
    try {
      const r = await runCheck(a);
      added += r.added;
      if (r.errors.length) problems.push(`${a.name}: ${r.errors.join("; ")}`);
    } catch (e) { problems.push(`${a.name}: ${e.message}`); }
    busy.delete(a.id);
  }
  flash(`Ran ${due.length} automatic alert${due.length > 1 ? "s" : ""}: ${added} new mention${added === 1 ? "" : "s"}.${problems.length ? ` Problems: ${problems.join(" | ")}` : ""}`,
    problems.length ? "err" : "ok");
  render();
}

// ---------- digests (no email from a web page: copy or download instead) ----------

const undigested = (alert) => mentionsOf(alert.id).filter((m) => !m.digested);

function digestText(alert, items) {
  const lines = [`${items.length} new mention${items.length === 1 ? "" : "s"}: ${alert.name}`, `Query: ${alert.query}`, ""];
  for (const p of ["high", "medium", "low"]) {
    const group = items.filter((m) => m.priority === p);
    if (!group.length) continue;
    lines.push(`${p.toUpperCase()} PRIORITY (${group.length})`);
    for (const m of group) {
      lines.push(`- ${m.title}`, `  ${m.url}`, `  ${m.source}${m.publishedAt ? " · " + m.publishedAt.slice(0, 10) : ""}`);
      if (m.snippet) lines.push(`  ${m.snippet.slice(0, 220)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function markDigested(items) {
  for (const m of items) m.digested = true;
  saveState();
}

function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "alert";
const today = () => new Date().toISOString().slice(0, 10);

// ---------- UI state ----------

const busy = new Set();          // alert ids being checked
let notice = null;               // { text, kind }
let draft = {};                  // new-alert form values kept after a validation error

function flash(text, kind = "ok") { notice = { text, kind }; }

// Navigate and draw once. Setting location.hash redraws via "hashchange", so drawing here
// too would use up the notice and the second draw would show the page without it.
function go(hash) {
  if (location.hash === hash || (hash === "#/" && !location.hash)) render();
  else location.hash = hash;
}

const fmtLocal = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const fmtDb = (s) => (s ? fmtLocal(Date.parse(s.replace(" ", "T") + "Z")) : "never");

function runsText(a) {
  const next = nextRunAt(a);
  if (next === null) return scheduleLabel(a);
  return `${scheduleLabel(a)} · next ${next <= Date.now() ? "when you open this page" : fmtLocal(next)}`;
}

const scheduleOptions = (selected = "manual") => Object.entries(SCHEDULES)
  .map(([v, s]) => `<option value="${v}" ${v === selected ? "selected" : ""}>${esc(s.label)}</option>`).join("");

function noticeHtml() {
  if (!notice) return "";
  const html = `<div class="notice ${notice.kind === "ok" ? "" : notice.kind}" role="status">${esc(notice.text)}</div>`;
  notice = null;
  return html;
}

function sourcesHtml() {
  const on = Boolean(serperKey());
  return `<table>
    <tr><td>✅ Hacker News</td><td class="muted">free, no key</td></tr>
    <tr><td>${on ? "✅" : "⚪"} News</td><td class="muted">${on ? "Google News via Serper" : "off: add a Serper key in Settings"}</td></tr>
    <tr><td>${on ? "✅" : "⚪"} Web</td><td class="muted">${on ? "Google via Serper (includes Reddit, X, Instagram pages Google has indexed)" : "off: add a Serper key in Settings"}</td></tr>
  </table>`;
}

// ---------- views ----------

function homeView() {
  const rows = state.alerts.slice().reverse().map((a) => `<tr>
      <td><a href="#/alert/${a.id}">${esc(a.name)}</a><div class="muted"><code>${esc(a.query)}</code></div></td>
      <td>${mentionsOf(a.id).length}</td>
      <td class="muted">${busy.has(a.id) ? "Checking…" : esc(runsText(a))}</td>
      <td class="muted">${esc(fmtDb(a.last_checked_at))}</td></tr>`).join("");
  const keyBanner = serperKey() ? "" : `<div class="notice info">Only Hacker News is searched until you add a free Serper key on the <a href="#/settings">Settings</a> page. It turns on Google web and news results.</div>`;
  return `${keyBanner}
    <div class="card"><h2>New alert</h2>
      <form data-action="create">
        <label for="f-name">Name</label>
        <input id="f-name" name="name" required maxlength="100" value="${esc(draft.name || "")}" placeholder="My brand">
        <label for="f-query">Query: names separated by commas (cleartrip, clear trip), or words, "exact phrases", AND / OR / NOT, -exclude, -site:yourbrand.com</label>
        <input id="f-query" name="query" required maxlength="300" value="${esc(draft.query || "")}" placeholder="acme, acme corp -site:acme.com">
        <label for="f-schedule">Runs</label>
        <select id="f-schedule" name="schedule">${scheduleOptions(draft.schedule)}</select>
        <div class="muted">Manual: only when you click Check now. Automatic: runs once a day, week or month <b>when you open this page</b> and it's due, searching that period.</div>
        <p><button>Create alert and run first check</button></p>
      </form></div>
    <div class="card"><h2>Alerts</h2>
      ${rows ? `<div class="wrap"><table><tr><th>Alert</th><th>Mentions</th><th>Runs</th><th>Last check</th></tr>${rows}</table></div>` : `<p class="muted">No alerts yet.</p>`}
    </div>
    <div class="card"><h3>Sources</h3>${sourcesHtml()}
      <p class="muted">Your alerts, mentions and key are saved only in this browser on this computer. Use Export on the Settings page to back them up or move them.</p></div>`;
}

function chartSvg(list) {
  const counts = new Map();
  for (const m of list) counts.set(mentionDay(m), (counts.get(mentionDay(m)) || 0) + 1);
  const days = [...Array(30)].map((_, i) => new Date(Date.now() - (29 - i) * 864e5).toISOString().slice(0, 10));
  const max = Math.max(1, ...days.map((d) => counts.get(d) || 0));
  const W = 840, H = 140, bw = W / 30;
  const bars = days.map((d, i) => {
    const n = counts.get(d) || 0, h = (n / max) * (H - 30);
    return `<rect x="${i * bw + 2}" y="${H - 18 - h}" width="${bw - 4}" height="${h}" fill="#1a5fb4" rx="2"><title>${d}: ${n}</title></rect>`
      + (i % 5 === 0 ? `<text x="${i * bw + 2}" y="${H - 4}" font-size="10" fill="#777">${d.slice(5)}</text>` : "");
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Mentions per day, last 30 days">
    <text x="0" y="10" font-size="10" fill="#777">max ${max}/day</text>${bars}</svg>`;
}

function alertView(a) {
  const list = mentionsOf(a.id);
  const pending = undigested(a).length;
  const isBusy = busy.has(a.id);
  const rows = list.map((m) => `<tr>
      <td><span class="pill ${esc(m.priority)}">${esc(m.priority)}</span></td>
      <td><a href="${esc(safeUrl(m.url))}" target="_blank" rel="noopener noreferrer">${esc(m.title || m.url)}</a>
        <div class="muted">${esc((m.snippet || "").slice(0, 220))}</div></td>
      <td>${esc(m.source)}</td><td class="muted">${esc(mentionDay(m))}</td></tr>`).join("");
  const credits = serperKey() ? "Uses 2 Serper credits." : "Hacker News only (no Serper key).";
  return `<div class="card"><h2>${esc(a.name)}</h2>
      <div class="muted"><code>${esc(a.query)}</code></div>
      <div class="muted">Runs: ${esc(runsText(a))} · last check ${esc(fmtDb(a.last_checked_at))}</div>
      <form data-action="check" data-id="${a.id}" class="row" style="margin-top:12px">
        <select name="window" aria-label="How far back to search" ${isBusy ? "disabled" : ""}>
          <option value="auto">Since last check (${esc(WINDOWS[windowFor(a)].label)})</option>
          ${Object.entries(WINDOWS).map(([v, w]) => `<option value="${v}">${esc(w.label[0].toUpperCase() + w.label.slice(1))}</option>`).join("")}
        </select>
        <button ${isBusy ? "disabled" : ""}>${isBusy ? "Checking…" : "Check now"}</button>
        <span class="muted">${credits}</span>
      </form>
      <div class="row" style="margin-top:12px">
        <button class="ghost" data-click="copy-digest" data-id="${a.id}" ${pending ? "" : "disabled"}>Copy digest (${pending} new)</button>
        <button class="ghost" data-click="download-digest" data-id="${a.id}" ${pending ? "" : "disabled"}>Download digest</button>
        <button class="danger" data-click="delete" data-id="${a.id}">Delete alert</button>
      </div>
      <form data-action="schedule" data-id="${a.id}" class="row" style="margin-top:12px">
        <label for="s-${a.id}" style="margin:0">Runs</label>
        <select id="s-${a.id}" name="schedule">${scheduleOptions(a.schedule)}</select>
        <button class="ghost">Save</button>
      </form>
    </div>
    <div class="card"><h3>Mentions per day</h3>${chartSvg(list)}</div>
    <div class="card">${rows ? `<div class="wrap"><table><tr><th></th><th>Mention</th><th>Source</th><th>Date</th></tr>${rows}</table></div>` : `<p class="muted">No mentions yet.</p>`}</div>`;
}

function settingsView() {
  const key = serperKey();
  return `<div class="card"><h2>Serper API key</h2>
      <p class="muted">Turns on Google web and news results. Get a free key at <a href="https://serper.dev" target="_blank" rel="noopener noreferrer">serper.dev</a>.
      It's saved only in this browser and sent only to Serper. Each check uses 2 credits.</p>
      <form data-action="save-key" class="row">
        <input name="key" type="password" autocomplete="off" style="flex:1;min-width:220px"
          placeholder="${key ? `Saved: ••••${esc(key.slice(-4))}. Paste a new key to replace it` : "Paste your Serper key"}" aria-label="Serper API key">
        <button>Save and test</button>
        ${key ? `<button type="button" class="ghost" data-click="remove-key">Remove key</button>` : ""}
      </form>
    </div>
    <div class="card"><h2>Your data</h2>
      <p class="muted">Alerts and mentions live only in this browser. Clearing browser data deletes them. Export makes a backup file you can import here or in another browser. Your Serper key is never included in exports.</p>
      <div class="row">
        <button class="ghost" data-click="export">Export data</button>
        <button class="ghost" data-click="import-pick">Import data…</button>
        <input type="file" id="import-file" accept="application/json,.json" data-change="import" hidden>
        <button class="danger" data-click="wipe">Delete all alerts</button>
      </div>
    </div>
    <div class="card"><h3>Sources</h3>${sourcesHtml()}</div>`;
}

function render() {
  const app = document.getElementById("app");
  const route = location.hash.replace(/^#/, "") || "/";
  const m = route.match(/^\/alert\/(\d+)$/);
  let body;
  if (route === "/settings") body = settingsView();
  else if (m && findAlert(Number(m[1]))) body = alertView(findAlert(Number(m[1])));
  else if (m) body = `<div class="card"><p>That alert doesn't exist in this browser. <a href="#/">Back to alerts</a></p></div>`;
  else body = homeView();
  app.innerHTML = noticeHtml() + body;
  document.title = route === "/settings" ? "Settings · Mention Alerts" : m && findAlert(Number(m[1])) ? `${findAlert(Number(m[1])).name} · Mention Alerts` : "Mention Alerts";
}

// ---------- actions ----------

async function checkAndReport(alert, window) {
  busy.add(alert.id);
  render();
  try {
    const r = await runCheck(alert, window);
    flash(`Checked the ${WINDOWS[r.window].label}: ${r.added} new mention${r.added === 1 ? "" : "s"}.${r.errors.length ? ` Problems: ${r.errors.join("; ")}` : ""}`,
      r.errors.length ? "err" : "ok");
  } catch (e) {
    flash(`Check failed: ${e.message}`, "err");
  } finally {
    busy.delete(alert.id);
    render();
  }
}

const formActions = {
  async create(form) {
    const data = Object.fromEntries(new FormData(form));
    const name = (data.name || "").trim();
    const query = (data.query || "").trim();
    const schedule = isValidSchedule(data.schedule) ? data.schedule : "manual";
    draft = { name, query, schedule };
    try { parse(query); } catch (e) { flash(`Query problem: ${e.message}`, "err"); return render(); }
    if (!name) { flash("Give the alert a name.", "err"); return render(); }
    const alert = { id: state.nextId++, name, query, schedule, created_at: nowDb(), last_checked_at: null };
    state.alerts.push(alert);
    state.mentions[alert.id] = [];
    saveState();
    draft = {};
    location.hash = `#/alert/${alert.id}`;
    await checkAndReport(alert, "auto");
  },
  async check(form) {
    const alert = findAlert(Number(form.dataset.id));
    if (!alert || busy.has(alert.id)) return;
    await checkAndReport(alert, new FormData(form).get("window"));
  },
  schedule(form) {
    const alert = findAlert(Number(form.dataset.id));
    const value = new FormData(form).get("schedule");
    if (!alert || !isValidSchedule(value)) return;
    alert.schedule = value;
    saveState();
    flash(`Runs: ${runsText(alert)}.`);
    render();
  },
  async "save-key"(form) {
    const key = String(new FormData(form).get("key") || "").trim();
    if (!key) { flash("Paste a key first.", "err"); return render(); }
    const previous = state.settings.serperKey;
    state.settings.serperKey = key;
    try {
      await serperSearch("search", "test", "week"); // one credit
      saveState();
      flash("Saved. The Serper key works: web and news search are on.");
    } catch (e) {
      state.settings.serperKey = previous;
      flash(`Not saved: ${e.message}`, "err");
    }
    render();
  },
};

const clickActions = {
  "copy-digest": async (id) => {
    const alert = findAlert(id);
    const items = undigested(alert);
    if (!items.length) return;
    try {
      await navigator.clipboard.writeText(digestText(alert, items));
      markDigested(items);
      flash(`Copied ${items.length} mention${items.length === 1 ? "" : "s"} to the clipboard. Paste them into an email or chat.`);
    } catch {
      flash("The browser blocked copying. Use Download digest instead.", "err");
    }
    render();
  },
  "download-digest": (id) => {
    const alert = findAlert(id);
    const items = undigested(alert);
    if (!items.length) return;
    download(`${slug(alert.name)}-mentions-${today()}.html`, renderDigestHtml(alert, items), "text/html");
    markDigested(items);
    flash(`Downloaded ${items.length} mention${items.length === 1 ? "" : "s"}.`);
    render();
  },
  delete: (id) => {
    const alert = findAlert(id);
    if (!alert || !confirm(`Delete "${alert.name}" and its ${mentionsOf(id).length} mentions from this browser?`)) return;
    state.alerts = state.alerts.filter((a) => a.id !== id);
    delete state.mentions[id];
    saveState();
    flash(`Deleted "${alert.name}".`);
    go("#/");
  },
  "remove-key": () => {
    if (!confirm("Remove the Serper key from this browser?")) return;
    state.settings.serperKey = "";
    saveState();
    flash("Key removed. Only Hacker News will be searched.");
    render();
  },
  export: () => {
    const { settings, ...rest } = state; // never export the key
    download(`mention-alerts-backup-${today()}.json`, JSON.stringify({ ...rest, exportedAt: new Date().toISOString() }, null, 2), "application/json");
    flash("Exported. The file has your alerts and mentions, but not your Serper key.");
    render();
  },
  "import-pick": () => document.getElementById("import-file").click(),
  wipe: () => {
    if (!confirm(`Delete all ${state.alerts.length} alerts and their mentions from this browser? Export first if you want a backup. Your Serper key is kept.`)) return;
    state = { ...blankState(), settings: state.settings };
    saveState();
    flash("All alerts deleted.");
    go("#/");
  },
};

async function importFile(file) {
  try {
    const data = JSON.parse(await file.text());
    const ok = Array.isArray(data.alerts) && data.mentions && typeof data.mentions === "object"
      && data.alerts.every((a) => Number.isInteger(a.id) && typeof a.name === "string" && typeof a.query === "string");
    if (!ok) throw new Error("this isn't a Mention Alerts export");
    for (const a of data.alerts) {
      parse(a.query); // reject broken queries up front
      if (!isValidSchedule(a.schedule)) a.schedule = "manual";
    }
    if (!confirm(`Replace the ${state.alerts.length} alerts in this browser with the ${data.alerts.length} in this file? Your Serper key is kept.`)) return;
    const nextId = Math.max(0, ...data.alerts.map((a) => a.id)) + 1;
    state = { version: 1, nextId, alerts: data.alerts, mentions: data.mentions, settings: state.settings };
    saveState();
    flash(`Imported ${data.alerts.length} alert${data.alerts.length === 1 ? "" : "s"}.`);
  } catch (e) {
    flash(`Import failed: ${e.message}`, "err");
  }
  go("#/");
}

document.addEventListener("submit", (e) => {
  const form = e.target.closest("form[data-action]");
  if (!form) return;
  e.preventDefault();
  formActions[form.dataset.action]?.(form);
});

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-click]");
  if (!btn) return;
  clickActions[btn.dataset.click]?.(Number(btn.dataset.id));
});

document.addEventListener("change", (e) => {
  if (e.target.matches("[data-change=import]") && e.target.files[0]) importFile(e.target.files[0]);
});

// Another tab changed the data: reload it.
window.addEventListener("storage", (e) => { if (e.key === STORE_KEY) { state = loadState(); render(); } });
window.addEventListener("hashchange", render);

render();
runDueOnOpen();
