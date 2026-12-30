import { apiFetch } from "./http";

// Wingman review panel — triage the Signal-insight feed inside Vellum.
// The upstream API ignores query params (returns ~950 recent pending
// insights), so we fetch once and filter/sort client-side. Default filter is
// "high signal" (high priority) to cut the noise the user flagged.

export interface Insight {
  id: string;
  type: "QUESTION" | "ACTION" | "ACTIVITY" | "OPPORTUNITY";
  content: string;
  sourceSnippet: string;
  sourceSender: string;
  confidence: number;
  priority: "high" | "medium" | "low";
  status: string;
  detectedAt: string;
}

interface WingmanDeps {
  // Create/open a note in the vault with the given markdown, so the user can
  // pull a digest (or a set of insights) onto the sheet and collaborate on it.
  openAsNote: (path: string, markdown: string) => Promise<void>;
}

interface WingmanDigest {
  id: string;
  generatedAt: string;
  periodStart?: string;
  periodEnd?: string;
  digestKind?: string;
  content: string;
  metadata?: {
    insightCount?: number;
    highActivityConversationCount?: number;
  };
}

export interface WingmanSummary {
  pending: number;
  highSignal: number;
  snoozed: number;
}

export function getWingmanSummary(): Promise<WingmanSummary> {
  return jget<WingmanSummary>("/api/wingman/summary");
}

let insights: Insight[] = [];
let filterPriority = "high"; // high | all
let filterType = "all"; // all | QUESTION | ACTION | ACTIVITY | OPPORTUNITY
let minConfidence = 0.8;
let search = "";
let digestMarkdown = "";
let digestDate = "";
let digest: WingmanDigest | null = null;
let snoozes: Record<string, string> = {};

async function jget<T>(url: string): Promise<T> {
  const r = await apiFetch(url);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as { error?: string }).error || `HTTP ${r.status}`);
  return body as T;
}

async function mutate(url: string, method: string, payload?: unknown): Promise<void> {
  const response = await apiFetch(url, {
    method,
    headers: payload ? { "Content-Type": "application/json" } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((body as { error?: string }).error || `HTTP ${response.status}`);
}

function ago(iso: string): string {
  const d = Date.now() - new Date(iso).getTime();
  const h = Math.floor(d / 3.6e6);
  if (h < 1) return `${Math.max(1, Math.floor(d / 6e4))}m`;
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function esc(s: string): string {
  const el = document.createElement("div");
  el.textContent = s;
  return el.innerHTML;
}

// Minimal, safe markdown → HTML for the digest (headings, bold, bullets).
function renderMd(md: string): string {
  const lines = esc(md).split("\n");
  const out: string[] = [];
  let inList = false;
  for (const raw of lines) {
    const line = raw.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) {
      if (!inList) (out.push("<ul>"), (inList = true));
      out.push(`<li>${bullet[1]}</li>`);
      continue;
    }
    if (inList) (out.push("</ul>"), (inList = false));
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) out.push(`<h${h[1].length}>${h[2]}</h${h[1].length}>`);
    else if (line.trim()) out.push(`<p>${line}</p>`);
  }
  if (inList) out.push("</ul>");
  return out.join("");
}

function filtered(): Insight[] {
  const q = search.trim().toLowerCase();
  return insights
    .filter((i) => filterPriority === "all" || i.priority === filterPriority)
    .filter((i) => filterType === "all" || i.type === filterType)
    .filter((i) => i.confidence >= minConfidence)
    .filter((i) => !snoozes[i.id] || new Date(snoozes[i.id]).getTime() <= Date.now())
    .filter(
      (i) =>
        !q ||
        i.content.toLowerCase().includes(q) ||
        i.sourceSender.toLowerCase().includes(q) ||
        i.sourceSnippet.toLowerCase().includes(q),
    )
    .sort((a, b) => +new Date(b.detectedAt) - +new Date(a.detectedAt));
}

export async function renderWingman(root: HTMLElement, deps: WingmanDeps) {
  root.innerHTML = `<div class="wm-loading muted">loading Wingman…</div>`;
  try {
    const [ins, dig, savedSnoozes] = await Promise.all([
      jget<Insight[]>("/api/wingman/insights"),
      jget<WingmanDigest>("/api/wingman/digest").catch(() => null),
      jget<Record<string, string>>("/api/wingman/snoozes").catch(() => ({})),
    ]);
    insights = ins;
    snoozes = savedSnoozes;
    digest = dig;
    digestMarkdown = dig?.content || "";
    digestDate = dig?.generatedAt ? new Date(dig.generatedAt).toLocaleDateString() : "";
  } catch (e) {
    root.innerHTML = `<div class="wm-error">Wingman unreachable — ${esc((e as Error).message)}<br><span class="muted">Check that Wingman is running, and that WINGMAN_API and WINGMAN_VELLUM_TOKEN are set on the Vellum server.</span></div>`;
    return;
  }
  paint(root, deps);
}

function paint(root: HTMLElement, deps: WingmanDeps) {
  const list = filtered();
  const digestWarning = describeDigestWarning();
  const counts = {
    high: insights.filter((i) => i.priority === "high").length,
    total: insights.length,
  };
  root.innerHTML = `
    <div class="wm">
      <div class="wm-head">
        <h1>Wingman <span class="muted">· extracted upstream</span></h1>
        <div class="wm-sub muted">${counts.total} recent · ${counts.high} high-priority${digestDate ? ` · digest ${esc(digestDate)}` : ""}</div>
      </div>
      ${digestWarning ? `<div class="wm-warning">${esc(digestWarning)}</div>` : ""}
      <div class="wm-controls">
        <select id="wm-pri">
          <option value="high">high priority</option>
          <option value="all">all priorities</option>
        </select>
        <select id="wm-type">
          <option value="all">all types</option>
          <option value="OPPORTUNITY">requests for help</option>
          <option value="QUESTION">questions</option>
          <option value="ACTION">actions</option>
          <option value="ACTIVITY">activity</option>
        </select>
        <select id="wm-confidence" title="Minimum confidence">
          <option value="0.8">80%+ confidence</option>
          <option value="0.6">60%+ confidence</option>
          <option value="0">all confidence</option>
        </select>
        <input id="wm-search" type="text" placeholder="search…" />
        <span class="grow"></span>
        <button id="wm-paper-review" title="Print the current Wingman review for paper or reMarkable">Paper review</button>
        <button id="wm-digest-note" title="Save Wingman's digest as a sourced Markdown note in the vault">Save digest note</button>
        <button id="wm-refresh" title="Refresh">⟲</button>
      </div>
      <div class="wm-count muted">${list.length} shown</div>
      <div class="wm-list"></div>
      ${digestMarkdown ? `<details class="wm-digest"><summary>Latest Wingman digest</summary><div class="wm-md">${renderMd(digestMarkdown)}</div></details>` : ""}
    </div>`;

  renderItems(root, deps, list);

  const pri = root.querySelector("#wm-pri") as HTMLSelectElement;
  const type = root.querySelector("#wm-type") as HTMLSelectElement;
  const confidence = root.querySelector("#wm-confidence") as HTMLSelectElement;
  const searchEl = root.querySelector("#wm-search") as HTMLInputElement;
  pri.value = filterPriority;
  type.value = filterType;
  confidence.value = String(minConfidence);
  searchEl.value = search;
  const rerender = () => paint(root, deps);
  pri.addEventListener("change", () => ((filterPriority = pri.value), rerender()));
  type.addEventListener("change", () => ((filterType = type.value), rerender()));
  confidence.addEventListener("change", () => ((minConfidence = Number(confidence.value)), rerender()));
  searchEl.addEventListener("input", () => {
    search = searchEl.value;
    // Re-render just the list to keep focus in the search box.
    const c = root.querySelector(".wm-count")!;
    const items = filtered();
    c.textContent = `${items.length} shown`;
    renderItems(root, deps, items);
  });
  root.querySelector("#wm-refresh")!.addEventListener("click", () => renderWingman(root, deps));
  root.querySelector("#wm-digest-note")!.addEventListener("click", async () => {
    if (!digest) return;
    await deps.openAsNote(digestNotePath(digest), digestNoteMarkdown(digest));
  });
  root.querySelector("#wm-paper-review")!.addEventListener("click", () => printReview(root));
}

function describeDigestWarning(): string {
  if (!digest) return "No Wingman daily digest is available.";
  const ageDays = Math.floor((Date.now() - new Date(digest.generatedAt).getTime()) / 86400000);
  const failures = digest.content.match(/Summary generation failed\./g)?.length || 0;
  const parts: string[] = [];
  if (ageDays >= 2) parts.push(`daily digest is ${ageDays} days old`);
  if (failures) parts.push(`${failures} channel ${failures === 1 ? "summary" : "summaries"} failed upstream`);
  return parts.length ? `Wingman status: ${parts.join("; ")}.` : "";
}

function printReview(root: HTMLElement) {
  const digestDetails = root.querySelector<HTMLDetailsElement>(".wm-digest");
  const wasOpen = digestDetails?.open ?? false;
  if (digestDetails) digestDetails.open = true;
  document.body.classList.add("paper-review");
  const restore = () => {
    document.body.classList.remove("paper-review");
    if (digestDetails) digestDetails.open = wasOpen;
    window.removeEventListener("afterprint", restore);
  };
  window.addEventListener("afterprint", restore);
  window.print();
}

function digestNotePath(value: WingmanDigest): string {
  return `wingman/digests/${value.generatedAt?.slice(0, 10) || "latest"}.md`;
}

function digestNoteMarkdown(value: WingmanDigest): string {
  const metadata = value.metadata || {};
  return [
    "---",
    "type: wingman-digest",
    `wingman_digest_id: ${value.id}`,
    `generated_at: ${value.generatedAt}`,
    `period_start: ${value.periodStart || ""}`,
    `period_end: ${value.periodEnd || ""}`,
    "source: wingman",
    "summarized_by: wingman",
    "vellum_processing: none",
    `insight_count: ${metadata.insightCount ?? ""}`,
    `active_channel_count: ${metadata.highActivityConversationCount ?? ""}`,
    "status: review",
    "---",
    "",
    value.content.trim(),
    "",
    "## Review",
    "",
    "- [ ] Follow up",
    "- [ ] Archive after review",
    "",
  ].join("\n");
}

function renderItems(root: HTMLElement, deps: WingmanDeps, items: Insight[]) {
  const list = root.querySelector(".wm-list")!;
  list.innerHTML = "";
  for (const insight of items) {
    const el = document.createElement("article");
    el.className = `wm-item pri-${insight.priority}`;
    el.innerHTML = `
      <div class="wm-item-top">
        <span class="wm-badge ${insight.type.toLowerCase()}">${insight.type === "OPPORTUNITY" ? "HELP REQUEST" : insight.type}</span>
        <span class="wm-conf">${Math.round(insight.confidence * 100)}%</span>
        <span class="wm-sender">${esc(insight.sourceSender)}</span>
        <span class="grow"></span>
        <span class="wm-ago muted">${ago(insight.detectedAt)}</span>
      </div>
      <div class="wm-content">${esc(insight.content)}</div>
      <div class="wm-snippet muted">“${esc(insight.sourceSnippet)}”</div>
      <div class="wm-actions">
        <button data-action="promote" title="Promote to a note">Promote</button>
        <span class="grow"></span>
        <button class="icon-btn" data-action="snooze" title="Snooze for 24 hours">◷</button>
        <button class="icon-btn" data-action="dismiss" title="Dismiss">×</button>
        <button class="icon-btn primary" data-action="acknowledge" title="Acknowledge">✓</button>
      </div>`;
    el.addEventListener("click", async (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
      if (!button || button.disabled) return;
      button.disabled = true;
      try {
        const action = button.dataset.action;
        if (action === "promote") {
          await deps.openAsNote(insightNotePath(insight), insightMarkdown(insight));
          await mutate(`/api/wingman/insights/${encodeURIComponent(insight.id)}/acknowledge`, "POST");
        } else if (action === "snooze") {
          const until = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
          await mutate(`/api/wingman/insights/${encodeURIComponent(insight.id)}/snooze`, "POST", { until });
          snoozes[insight.id] = until;
        } else if (action === "dismiss") {
          await mutate(`/api/wingman/insights/${encodeURIComponent(insight.id)}`, "DELETE");
        } else {
          await mutate(`/api/wingman/insights/${encodeURIComponent(insight.id)}/acknowledge`, "POST");
        }
        if (action !== "snooze") insights = insights.filter((item) => item.id !== insight.id);
        paint(root, deps);
      } catch (error) {
        button.disabled = false;
        button.title = (error as Error).message;
        el.classList.add("action-error");
      }
    });
    list.appendChild(el);
  }
}

function insightNotePath(insight: Insight): string {
  const day = insight.detectedAt.slice(0, 10);
  const slug = insight.content
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "insight";
  return `wingman/inbox/${day}-${slug}-${insight.id.slice(0, 8)}.md`;
}

function insightMarkdown(insight: Insight): string {
  return `---\ntype: wingman-insight\nwingman_id: ${insight.id}\nsource_sender: ${JSON.stringify(insight.sourceSender)}\ndetected_at: ${insight.detectedAt}\npriority: ${insight.priority}\nconfidence: ${insight.confidence}\n---\n\n# ${insight.content}\n\n> ${insight.sourceSnippet.replace(/\n/g, "\n> ")}\n\n## Next action\n\n- [ ] \n`;
}
