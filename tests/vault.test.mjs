import test from "node:test";
import assert from "node:assert/strict";
import { contentRevision } from "../server/vault.mjs";

test("content revisions change with document content", () => {
  assert.equal(contentRevision("same"), contentRevision("same"));
  assert.notEqual(contentRevision("before"), contentRevision("after"));
  assert.match(contentRevision("note"), /^[a-f0-9]{64}$/);
});
