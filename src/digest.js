import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { alerts, mentions, settings, ROOT } from "./db.js";
import { renderDigestHtml } from "./core.js";

export { esc, safeUrl } from "./core.js";

async function deliver(alert, subject, html, log) {
  if (settings.get("RESEND_API_KEY")) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${settings.get("RESEND_API_KEY")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: settings.get("EMAIL_FROM"), to: [alert.email], subject, html }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
    log(`[digest] emailed ${alert.email}: ${subject}`);
  } else {
    const dir = join(ROOT, "outbox");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `alert-${alert.id}-${new Date().toISOString().replace(/[:.]/g, "-")}.html`);
    writeFileSync(file, html);
    log(`[digest] no RESEND_API_KEY; wrote ${file}`);
  }
}

// Emails every mention not sent yet. Called after each automatic run and by "Send digest now".
export async function sendDigest(alert, { log = console.log } = {}) {
  const items = mentions.unsent(alert.id);
  if (!items.length) return 0;
  const subject = `${items.length} new mention${items.length === 1 ? "" : "s"} for "${alert.name}"`;
  await deliver(alert, subject, renderDigestHtml(alert, items), log);
  mentions.markSent(items.map((m) => m.id));
  alerts.markDigested(alert.id);
  return items.length;
}
