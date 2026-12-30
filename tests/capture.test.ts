import { test } from "node:test";
import assert from "node:assert/strict";
import { appendCapture, isSubmitKey, separateCaptureNote, separateCapturePath } from "../src/capture.ts";

test("appendCapture adds a timestamped bullet after trimming trailing space", () => {
  const note = "# Monday\n\n## Captures\n\n\n";
  assert.equal(appendCapture(note, "call Sam", "9:14 AM"), "# Monday\n\n## Captures\n- 9:14 AM — call Sam\n");
});

test("appendCapture indents later lines of a multi-line capture", () => {
  assert.equal(appendCapture("x", "one\ntwo", "9:14 AM"), "x\n- 9:14 AM — one\n  two\n");
});

test("separateCapturePath slugs the first words under inbox/", () => {
  const now = new Date(2026, 10, 30, 9, 5);
  assert.equal(
    separateCapturePath("Idea: price the TAK bundle per seat, not per site!", "2026-11-30", now),
    "inbox/2026-11-30-0905-idea-price-the-tak-bundle-per.md",
  );
});

test("separateCapturePath drops the slug when the text has no usable words", () => {
  assert.equal(separateCapturePath("!!! ???", "2026-11-30", new Date(2026, 10, 30, 14, 30)), "inbox/2026-11-30-1430.md");
});

test("separateCaptureNote marks the note as a capture", () => {
  assert.equal(separateCaptureNote("call Sam", "2026-11-30"), "---\ntype: capture\ndate: 2026-11-30\n---\n\ncall Sam\n");
});

test("isSubmitKey takes Cmd-Enter or Ctrl-Enter, not plain Enter", () => {
  assert.equal(isSubmitKey({ key: "Enter", metaKey: true, ctrlKey: false }), true);
  assert.equal(isSubmitKey({ key: "Enter", metaKey: false, ctrlKey: true }), true);
  assert.equal(isSubmitKey({ key: "Enter", metaKey: false, ctrlKey: false }), false);
  assert.equal(isSubmitKey({ key: "k", metaKey: true, ctrlKey: false }), false);
});
