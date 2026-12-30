import test from "node:test";
import assert from "node:assert/strict";
import { isWikiPath, pageModeFor, writablePath } from "../src/page-mode.ts";

test("the editor knows a wiki page, a writable note, and a read-only one", () => {
  assert.equal(pageModeFor("wiki/concepts/x.md", ["raw"]), "wiki");
  assert.equal(pageModeFor("raw/daily/2026-10-01.md", ["raw"]), "writable");
  assert.equal(pageModeFor("index.md", ["raw"]), "readonly");
  assert.equal(pageModeFor("rawish/x.md", ["raw"]), "readonly");
  assert.equal(pageModeFor("inbox/x.md", ["raw", "inbox"]), "writable");
});

test("new notes land under the first writable root unless they name one", () => {
  assert.equal(writablePath("daily/2026-10-01.md", ["raw"]), "raw/daily/2026-10-01.md");
  assert.equal(writablePath("raw/ideas/x.md", ["raw"]), "raw/ideas/x.md");
  assert.equal(writablePath("/wingman/digests/x.md", ["raw"]), "raw/wingman/digests/x.md");
});

test("a wiki path is never rewritten into raw/wiki/", () => {
  assert.equal(writablePath("wiki/concepts/new.md", ["raw"]), "wiki/concepts/new.md");
  assert.equal(writablePath("/Wiki/x.md", ["raw"]), "Wiki/x.md");
  assert.equal(isWikiPath("wiki/concepts/new.md"), true);
  assert.equal(isWikiPath("WIKI/x.md"), true);
  assert.equal(isWikiPath("wikipedia/x.md"), false);
});
