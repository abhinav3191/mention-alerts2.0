// Tiny static server for previewing the web app locally:
//   http://localhost:3040/docs/   the built single file (what you'd host)
//   http://localhost:3040/web/    the source version (edit web/app.js, refresh)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join, normalize, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.WEB_PORT || 3040);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json" };
const ALLOWED = [`${sep}docs${sep}`, `${sep}web${sep}`, `${sep}src${sep}`];

createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  if (path === "/") { res.writeHead(302, { Location: "/docs/" }); return res.end(); }
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(root, path));
  // Only serve the app folders; never data/, .env, etc.
  if (!file.startsWith(root) || !ALLOWED.some((d) => file.slice(root.length).startsWith(d))) {
    res.writeHead(404); return res.end("Not found");
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404); res.end("Not found");
  }
}).listen(PORT, () => console.log(`Web app preview on http://localhost:${PORT}/docs/`));
