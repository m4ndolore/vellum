import fs from "node:fs/promises";
import path from "node:path";
import { VAULT } from "./vault.mjs";

const STOP = new Set(
  "a an and are as at be been but by can do for from had has have how i if in into is it its me my not of on or our so than that the their them then there these they this to up was we were what when where which who why will with you your".split(" "),
);

// What the chat, inline and /api/context index reads. Answers come from
// wiki/ (SYNTHESIS), so by default only wiki/ is indexed: not raw/, not the
// vault-root log and index, not older folders like daily/ or inbox/.
//
//   VELLUM_AI_INCLUDE  comma list of top-level folders to index (default
//                      "wiki"); "all" indexes the whole vault.
//   VELLUM_AI_EXCLUDE  comma list of folders to skip inside that (default
//                      "raw"); "none" skips nothing and, with no include set,
//                      opts out of the wiki-only default.
//
// Empty counts as unset, so a compose file passing VELLUM_AI_EXCLUDE= through
// keeps the default.
export function aiExcludes(env = process.env) {
  const value = String(env.VELLUM_AI_EXCLUDE ?? "").trim();
  if (!value) return ["raw"];
  if (value.toLowerCase() === "none") return [];
  return folderList(value);
}

// null means the whole vault.
export function aiIncludes(env = process.env) {
  const value = String(env.VELLUM_AI_INCLUDE ?? "").trim();
  if (value) return value.toLowerCase() === "all" ? null : folderList(value);
  if (String(env.VELLUM_AI_EXCLUDE ?? "").trim().toLowerCase() === "none") return null;
  return ["wiki"];
}

function folderList(value) {
  return value
    .split(",")
    .map((item) => item.trim().replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
}

function isExcluded(rel, excluded) {
  const folded = rel.toLowerCase();
  return excluded.some((prefix) => {
    const p = prefix.toLowerCase();
    return folded === p || folded.startsWith(`${p}/`);
  });
}

// Whether a path can hold indexed notes: inside an included folder, or a
// folder on the way down to one. A file at the vault root is never included
// unless the whole vault is.
function isIncluded(rel, included, isDir) {
  if (!included) return true;
  const folded = rel.toLowerCase();
  return included.some((prefix) => {
    const p = prefix.toLowerCase();
    if (folded === p || folded.startsWith(`${p}/`)) return true;
    return isDir && p.startsWith(`${folded}/`);
  });
}

export function createRetriever(root = VAULT, env = process.env) {
  const excluded = aiExcludes(env);
  const included = aiIncludes(env);
  let cache = [];
  let indexedAt = 0;

  return {
    async search(query, options = {}) {
      if (Date.now() - indexedAt > 30_000) {
        cache = await buildIndex(root, excluded, included);
        indexedAt = Date.now();
      }
      return rankChunks(cache, query, options);
    },
    invalidate() {
      indexedAt = 0;
    },
  };
}

export async function buildIndex(root, excluded = [], included = null) {
  const chunks = [];
  async function walk(dir, relDir = "") {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isExcluded(rel, excluded)) continue;
      const absolute = path.join(dir, entry.name);
      // A top-level directory symlink is a mount point (raw -> ~/Dev/notes is
      // the real case), so it is walked like a folder. Deeper links are not.
      const mount = !relDir && entry.isSymbolicLink() && (await fs.stat(absolute).catch(() => null))?.isDirectory();
      const isDir = entry.isDirectory() || mount;
      if (!isIncluded(rel, included, isDir)) continue;
      if (isDir) await walk(absolute, rel);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const markdown = await fs.readFile(absolute, "utf8").catch(() => "");
        chunks.push(...chunkMarkdown(rel, markdown));
      }
    }
  }
  await walk(root);
  return chunks;
}

export function chunkMarkdown(filePath, markdown) {
  const withoutFrontmatter = markdown.replace(/^---\n[\s\S]*?\n---\s*/, "");
  const lines = withoutFrontmatter.split("\n");
  const sections = [];
  let heading = path.basename(filePath, ".md");
  let body = [];
  const flush = () => {
    const text = body.join("\n").trim();
    if (text) sections.push(...splitSection(filePath, heading, text));
    body = [];
  };
  for (const line of lines) {
    const match = line.match(/^#{1,4}\s+(.+)$/);
    if (match) {
      flush();
      heading = match[1].trim();
    } else body.push(line);
  }
  flush();
  return sections;
}

function splitSection(filePath, heading, text) {
  const paragraphs = text.split(/\n\s*\n/).map((item) => item.trim()).filter(Boolean);
  const chunks = [];
  let group = [];
  let length = 0;
  for (const paragraph of paragraphs) {
    if (group.length && length + paragraph.length > 1800) {
      chunks.push(makeChunk(filePath, heading, group.join("\n\n")));
      group = [];
      length = 0;
    }
    group.push(paragraph);
    length += paragraph.length;
  }
  if (group.length) chunks.push(makeChunk(filePath, heading, group.join("\n\n")));
  return chunks;
}

function makeChunk(filePath, heading, text) {
  return { path: filePath, heading, text };
}

export function rankChunks(chunks, query, { limit = 5, excludePath = "" } = {}) {
  const normalized = String(query || "").toLowerCase().trim();
  const terms = [...new Set(normalized.match(/[a-z0-9][a-z0-9'-]+/g) || [])]
    .filter((term) => term.length > 2 && !STOP.has(term))
    .slice(0, 20);
  if (!terms.length) return [];
  return chunks
    .filter((chunk) => chunk.path !== excludePath)
    .map((chunk) => {
      const file = chunk.path.toLowerCase();
      const heading = chunk.heading.toLowerCase();
      const text = chunk.text.toLowerCase();
      let score = normalized.length > 8 && text.includes(normalized) ? 12 : 0;
      for (const term of terms) {
        if (file.includes(term)) score += 8;
        if (heading.includes(term)) score += 5;
        score += Math.min(4, text.split(term).length - 1);
      }
      return { ...chunk, score };
    })
    .filter((chunk) => chunk.score > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, Math.max(1, Math.min(8, limit)))
    .map((chunk) => ({
      path: chunk.path,
      heading: chunk.heading,
      excerpt: chunk.text.slice(0, 1200),
      score: chunk.score,
    }));
}
