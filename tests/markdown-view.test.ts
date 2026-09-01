import test from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import {
  frontmatterRange,
  markdownDecorations,
  noteTitleFromPath,
  vellumMarkdown,
} from "../src/markdown-view";

function stateFrom(doc: string) {
  return EditorState.create({ doc, extensions: [vellumMarkdown()] });
}

test("note title is the filename stem, like Obsidian's inline title", () => {
  assert.equal(noteTitleFromPath("Camillia update.md"), "Camillia update");
  assert.equal(noteTitleFromPath("raw/personal/PT with Kaitlyn.md"), "PT with Kaitlyn");
  assert.equal(noteTitleFromPath("daily/2026-08-24.md"), "2026-08-24");
  assert.equal(noteTitleFromPath("wiki/STATUS.MD"), "STATUS");
});

test("heading lines are classified by ATX level so the canvas can size them", () => {
  const state = stateFrom("# Title\n\n## Section\n\nbody\n### Nested\n");
  const chrome = markdownDecorations(state);
  assert.deepEqual(
    chrome.lines.map((line) => ({ text: state.doc.lineAt(line.from).text, class: line.class })),
    [
      { text: "# Title", class: "cm-md-h1" },
      { text: "## Section", class: "cm-md-h2" },
      { text: "### Nested", class: "cm-md-h3" },
    ],
  );
});

test("setext headings count as H1/H2", () => {
  const state = stateFrom("Title\n=====\n\nSection\n-------\n");
  const chrome = markdownDecorations(state);
  const classes = chrome.lines.map((line) => line.class);
  assert.ok(classes.includes("cm-md-h1"));
  assert.ok(classes.includes("cm-md-h2"));
});

test("ATX hashes are marked so inactive lines can hide them", () => {
  const state = stateFrom("# Title\n\n## Section\n");
  const marks = markdownDecorations(state).marks.filter((m) => m.class === "cm-md-heading-mark");
  assert.ok(marks.length >= 2);
  assert.equal(state.doc.sliceString(marks[0].from, marks[0].to).trimStart()[0], "#");
});

test("emphasis and strong markers are marked so inactive lines render as formatted text", () => {
  const state = stateFrom("**bold** and *italic*\n");
  const marks = markdownDecorations(state).marks.filter((m) => m.class === "cm-md-inline-mark");
  const chars = marks.map((m) => state.doc.sliceString(m.from, m.to)).join("");
  assert.ok(chars.includes("*"));
  assert.ok(marks.length >= 4);
});

test("YAML frontmatter is a muted range, not the note title", () => {
  const doc = "---\ntype: daily\ndate: 2026-08-24\n---\n\n# Thursday\n";
  const range = frontmatterRange(doc);
  assert.ok(range);
  assert.equal(doc.slice(range.from, range.to).startsWith("---"), true);
  assert.equal(doc.slice(range.from, range.to).includes("type: daily"), true);
  assert.equal(doc.slice(range.to).includes("# Thursday"), true);

  const chrome = markdownDecorations(stateFrom(doc));
  assert.ok(chrome.lines.some((line) => line.class === "cm-md-frontmatter"));
  assert.ok(chrome.lines.some((line) => line.class === "cm-md-h1"));
});

test("GFM strikethrough markers are hidden like other inline markers", () => {
  const doc = "dropped ~~that idea~~ today\n";
  const chrome = markdownDecorations(stateFrom(doc));
  const marks = chrome.marks.filter((mark) => mark.class === "cm-md-inline-mark");
  assert.equal(marks.length, 2, "plain markdown() never emits StrikethroughMark, so ~~ shows raw");
  assert.deepEqual(marks.map((mark) => doc.slice(mark.from, mark.to)), ["~~", "~~"]);
});

test("GFM task list checkboxes survive the parser the capture prompt promises", () => {
  const state = stateFrom("- [ ] call Jane\n- [x] send the draft\n");
  assert.doesNotThrow(() => markdownDecorations(state));
});
