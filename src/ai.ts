import { apiFetch } from "./http";

export interface VaultContext {
  path: string;
  heading: string;
  excerpt: string;
  score: number;
}

export async function retrieveContext(query: string, excludePath = ""): Promise<VaultContext[]> {
  const params = new URLSearchParams({ q: query, exclude: excludePath });
  const response = await apiFetch(`/api/context?${params}`);
  if (!response.ok) throw new Error(`Context request failed: HTTP ${response.status}`);
  return ((await response.json()) as { results: VaultContext[] }).results;
}

// Thin client over the Vellum API. Streams tokens via SSE and calls
// `onToken` for each. Both editor (suggest) and drawer (chat) use this.

async function streamPost(
  path: string,
  payload: unknown,
  onToken: (t: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await apiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok || !res.body) {
    const msg = await res.text().catch(() => res.statusText);
    throw new Error(`AI request failed: ${msg}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith("data:")) continue;
      const data = s.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const obj = JSON.parse(data);
        if (obj.error) throw new Error(obj.error);
        if (typeof obj.t === "string") onToken(obj.t);
      } catch (e) {
        if (e instanceof SyntaxError) continue;
        throw e;
      }
    }
  }
}

export function suggest(
  doc: string,
  selection: string,
  instruction: string,
  onToken: (t: string) => void,
  signal?: AbortSignal,
  context: VaultContext[] = [],
): Promise<void> {
  return streamPost("/api/suggest", { doc, selection, instruction, context }, onToken, signal);
}

export interface ChatMsg {
  role: "user" | "assistant";
  content: string;
}

export function chat(
  doc: string,
  messages: ChatMsg[],
  onToken: (t: string) => void,
  context: VaultContext[] = [],
): Promise<void> {
  return streamPost("/api/chat", { doc, messages, context }, onToken);
}

// Inline autocomplete (ghost text) from the cursor. Abortable via signal.
export function complete(
  before: string,
  after: string,
  onToken: (t: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  return streamPost("/api/complete", { before, after }, onToken, signal);
}

// One ambient observation about the whole doc, for the drawer.
export function ambient(doc: string, onToken: (t: string) => void, signal?: AbortSignal): Promise<void> {
  return streamPost("/api/ambient", { doc }, onToken, signal);
}
