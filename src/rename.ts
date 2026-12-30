// Helpers for the Rename action on wiki pages (server/rename.mjs does the work).

// The page title from YAML frontmatter, unquoted; "" when there is none.
export function wikiTitle(text: string): string {
  const fm = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  const line = fm ? /^title:[ \t]*(.*)$/m.exec(fm[1]) : null;
  if (!line) return "";
  const raw = line[1].trim();
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
  return raw;
}

// A file name for a title, in the wiki's style: lowercase words joined by
// hyphens ("Capt Jordan Avery" -> "capt-jordan-avery").
export function slugForTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

// "wiki/people/jordan-avery.md" -> "jordan-avery"
export function fileStem(path: string): string {
  return (path.split("/").pop() || "").replace(/\.md$/i, "");
}

// "wiki/people/jordan-avery.md" -> "wiki/people"
export function folderOf(path: string): string {
  const parts = path.split("/");
  parts.pop();
  return parts.join("/");
}

// The confirm text shown before a rename runs, from the server's dry run.
export function renamePlanText(plan: { from: string; to: string; changed: string[] }, oldTitle: string, newTitle: string): string {
  const others = plan.changed.filter((p) => p !== plan.to && p !== plan.from);
  const shown = others.slice(0, 12);
  const more = others.length > shown.length ? `\n…and ${others.length - shown.length} more` : "";
  const heading = newTitle !== oldTitle ? `Rename "${oldTitle}" to "${newTitle}"?` : `Move "${oldTitle}"?`;
  const pages = others.length
    ? `Links and mentions also change on ${others.length} page${others.length === 1 ? "" : "s"}:\n${shown.join("\n")}${more}`
    : "No other page links to it.";
  return (
    `${heading}\n\n${plan.from}\n→ ${plan.to}\n\n${pages}\n\n` +
    "The rename is committed to the knowledge base right away. gbrain and Anymouse update within a few minutes."
  );
}
