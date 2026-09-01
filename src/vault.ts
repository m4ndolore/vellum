import { apiFetch } from "./http";

// Front-end client for the vault file API (server/vault.mjs).

export interface TreeNode {
  type: "dir" | "file";
  name: string;
  path: string;
  children?: TreeNode[];
}

async function jget<T>(url: string): Promise<T> {
  const r = await apiFetch(url);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as { error?: string }).error || `HTTP ${r.status}`);
  return body as T;
}
async function jsend<T>(url: string, method: string, payload: unknown): Promise<T> {
  const r = await apiFetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as { error?: string }).error || `HTTP ${r.status}`);
  return body as T;
}

export function listFiles(): Promise<{ root: string; tree: TreeNode[] }> {
  return jget("/api/files");
}
export function readFile(path: string): Promise<{ path: string; content: string; revision: string; mtime: number }> {
  return jget(`/api/file?path=${encodeURIComponent(path)}`);
}

export class ChangedOnDiskError extends Error {
  constructor(public revision: string, public mtime: number) {
    super("changed_on_disk");
  }
}

// Save, guarded by baseMtime: if the file changed on disk since it was loaded,
// the server 409s and we surface a ChangedOnDiskError instead of overwriting.
export async function saveFile(
  path: string,
  content: string,
  baseRevision?: string,
): Promise<{ ok: true; revision: string; mtime: number }> {
  const r = await apiFetch("/api/file", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, content, baseRevision }),
  });
  const body = await r.json().catch(() => ({}));
  if (r.status === 409 && (body as { error?: string }).error === "changed_on_disk") {
    throw new ChangedOnDiskError(
      (body as { revision?: string }).revision || "",
      (body as { mtime: number }).mtime,
    );
  }
  if (!r.ok) throw new Error((body as { error?: string }).error || `HTTP ${r.status}`);
  return body as { ok: true; revision: string; mtime: number };
}
export function createFile(path: string, content?: string): Promise<{ created: true; revision: string }> {
  return jsend("/api/file", "POST", { path, content });
}
