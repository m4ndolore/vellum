import test from "node:test";
import assert from "node:assert/strict";
import { selectNextInsight } from "../server/wingman.mjs";

const insights = [
  { id: "low", priority: "low", confidence: 0.99, detectedAt: "2026-08-01" },
  { id: "high-weak", priority: "high", confidence: 0.7, detectedAt: "2026-08-02" },
  { id: "high-strong", priority: "high", confidence: 0.95, detectedAt: "2026-08-03" },
];

test("Wingman next prioritizes priority before confidence", () => {
  assert.equal(selectNextInsight(insights).id, "high-strong");
  assert.equal(selectNextInsight(insights, "high-strong").id, "high-weak");
});

test("Wingman next wraps and handles an empty queue", () => {
  assert.equal(selectNextInsight(insights, "low").id, "high-strong");
  assert.equal(selectNextInsight([]), null);
});
