// Builds docs/index.html: the web app as ONE self-contained file (no other files needed),
// ready for GitHub Pages, Netlify, Cloudflare Pages, or opening straight from disk.
//
// It inlines src/query.js, src/schedule.js, src/core.js and web/app.js into a single
// <script type="module">, removing their import/export lines. Those files only import each other.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = ["src/query.js", "src/schedule.js", "src/core.js", "web/app.js"]; // dependency order

const declared = new Map();
const parts = FILES.map((file) => {
  let code = readFileSync(join(root, file), "utf8");
  // Drop module plumbing: everything ends up in one scope.
  code = code.replace(/^import\s[^;]+;\s*$/gm, "").replace(/^export\s*\{[^}]*\}\s*from\s*[^;]+;\s*$/gm, "").replace(/^export\s+/gm, "");
  if (/^\s*(import|export)\s/m.test(code)) throw new Error(`${file}: an import/export the build can't inline is left over`);
  // Two files declaring the same top-level name would break the single scope.
  for (const [, name] of code.matchAll(/^(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)) {
    if (declared.has(name)) throw new Error(`"${name}" is declared in both ${declared.get(name)} and ${file}`);
    declared.set(name, file);
  }
  return `// ----- ${file} -----\n${code.trim()}\n`;
});

const script = parts.join("\n");
if (/<\/script/i.test(script)) throw new Error("The inlined code contains </script, which would end the script tag early");

const html = readFileSync(join(root, "web/index.html"), "utf8");
const marker = /<!-- APP -->[\s\S]*<!-- \/APP -->/;
if (!marker.test(html)) throw new Error("web/index.html is missing the <!-- APP --> … <!-- /APP --> markers");
const out = html.replace(marker, () => `<script type="module">\n${script}</script>`);

mkdirSync(join(root, "docs"), { recursive: true });
writeFileSync(join(root, "docs/index.html"), out);
console.log(`Built docs/index.html (${(out.length / 1024).toFixed(1)} KB, ${declared.size} top-level names, no duplicates)`);
