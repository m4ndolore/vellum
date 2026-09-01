export type MetricKind = "ghost" | "suggestion" | "chat" | "ambient";
export type MetricOutcome = "shown" | "accepted" | "rejected" | "completed" | "error";

interface MetricBucket {
  shown: number;
  accepted: number;
  rejected: number;
  completed: number;
  error: number;
  latencyCount: number;
  latencyTotalMs: number;
}

const KEY = "vellum.aiMetrics.v1";
const empty = (): MetricBucket => ({
  shown: 0, accepted: 0, rejected: 0, completed: 0, error: 0,
  latencyCount: 0, latencyTotalMs: 0,
});

function read(): Record<MetricKind, MetricBucket> {
  const base = { ghost: empty(), suggestion: empty(), chat: empty(), ambient: empty() };
  if (typeof localStorage === "undefined") return base;
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || "{}");
    for (const kind of Object.keys(base) as MetricKind[]) base[kind] = { ...base[kind], ...stored[kind] };
  } catch {
    // Ignore malformed local diagnostics and start a fresh aggregate.
  }
  return base;
}

export function recordMetric(kind: MetricKind, outcome: MetricOutcome, latencyMs?: number) {
  if (typeof localStorage === "undefined") return;
  const metrics = read();
  metrics[kind][outcome] += 1;
  if (typeof latencyMs === "number" && Number.isFinite(latencyMs)) {
    metrics[kind].latencyCount += 1;
    metrics[kind].latencyTotalMs += Math.max(0, latencyMs);
  }
  localStorage.setItem(KEY, JSON.stringify(metrics));
}

export function metricSummary() {
  return read();
}

export function clearMetrics() {
  if (typeof localStorage !== "undefined") localStorage.removeItem(KEY);
}
