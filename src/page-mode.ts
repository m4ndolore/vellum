// How the editor treats a page, from its vault path. The server enforces the
// same rules (server/write-policy.mjs); this only lets the UI say so up front.
//   writable  under a writable root (raw/ by default): autosaves as usual
//   wiki      a wiki page: saving files a correction, the page is untouched
//   readonly  anything else: shown, not editable

export type PageMode = "writable" | "wiki" | "readonly";

export function pageModeFor(path: string, writable: string[], wiki = "wiki"): PageMode {
  if (path === wiki || path.startsWith(`${wiki}/`)) return "wiki";
  return inWritableRoot(path, writable) ? "writable" : "readonly";
}

export function inWritableRoot(path: string, writable: string[]): boolean {
  return writable.some((root) => path === root || path.startsWith(`${root}/`));
}

export function isWikiPath(path: string, wiki = "wiki"): boolean {
  const clean = path.replace(/^\/+/, "").toLowerCase();
  return clean === wiki.toLowerCase() || clean.startsWith(`${wiki.toLowerCase()}/`);
}

// A new note's path lands under the first writable root unless it already
// names one, so "ideas/x.md" becomes "raw/ideas/x.md". A wiki path is left as
// is rather than turned into raw/wiki/...: wiki pages come from ingest, so the
// caller refuses it and the server would answer 403.
export function writablePath(path: string, writable: string[], wiki = "wiki"): string {
  const clean = path.replace(/^\/+/, "");
  if (!writable.length || inWritableRoot(clean, writable) || isWikiPath(clean, wiki)) return clean;
  return `${writable[0]}/${clean}`;
}
