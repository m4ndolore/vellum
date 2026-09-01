// Loads .env.local then .env into process.env (real env wins) as an import
// side-effect. Imported FIRST — before any module that reads env at import time
// (e.g. vault.mjs computing its path) — so every module sees the loaded values.

import fs from "node:fs";

for (const file of [".env.local", ".env"]) {
  let text = "";
  try {
    text = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  } catch {
    continue;
  }
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
