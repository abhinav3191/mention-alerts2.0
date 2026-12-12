import { parse } from "./query.js";
import { sources, ENGINE_SOURCES } from "./sources.js";
import { alerts, mentions } from "./db.js";
import { windowFor, isDue, WINDOWS } from "./schedule.js";
import { sendDigest } from "./digest.js";
import { planSearches, processResults } from "./core.js";

// Kept here too so existing imports keep working.
export { normalizeUrl, excerpt, scoreMention } from "./core.js";

// window: "auto" (see schedule.js) or "day" | "week" | "month".
export async function checkAlert(alert, { window = "auto", log = console.log } = {}) {
  const win = windowFor(alert, window);
  const ast = parse(alert.query);
  const errors = [];
  const raw = [];

  await Promise.all(planSearches(ast, Object.keys(sources), ENGINE_SOURCES).map(async ({ name, q }) => {
    try { raw.push(...await sources[name](q, win)); }
    catch (e) { errors.push(`${name} (${q}): ${e.message}`); }
  }));

  const { resultCount, matchedCount, mentions: found } = processResults(ast, raw, win);
  let added = 0;
  for (const m of found) if (mentions.insert({ alertId: alert.id, ...m })) added++;
  alerts.markChecked(alert.id);

  log(`[check] alert #${alert.id} "${alert.name}" (${WINDOWS[win].label}): ${resultCount} results, ${matchedCount} matched, ${added} new mentions${errors.length ? `, ${errors.length} source errors` : ""}`);
  for (const e of errors) log(`  ! ${e}`);
  return { results: resultCount, added, errors, window: win };
}

// Automatic alerts whose time has come: check, then email what's new.
// Manual alerts never run here. `all: true` runs every alert now (CLI "check --all").
export async function runDueAlerts({ all = false, log = console.log } = {}) {
  let ran = 0;
  for (const alert of alerts.all()) {
    if (!all && !isDue(alert)) continue;
    try {
      await checkAlert(alert, { log });
      await sendDigest(alerts.get(alert.id), { log });
      ran++;
    } catch (e) { log(`[run] alert #${alert.id} failed: ${e.message}`); }
  }
  return ran;
}
