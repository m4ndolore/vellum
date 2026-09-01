import test from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import { acceptedDocument, setSuggestion, suggestionField } from "../src/suggestion";

test("pending replacement serializes the original human passage", () => {
  let state = EditorState.create({ doc: "alpha old omega", extensions: [suggestionField] });
  state = state.update({
    changes: { from: 6, to: 9, insert: "new" },
    effects: setSuggestion.of({ from: 6, to: 9, original: "old" }),
  }).state;
  assert.equal(state.doc.toString(), "alpha new omega");
  assert.equal(acceptedDocument(state), "alpha old omega");
});

test("pending insertion is omitted from serialized content", () => {
  let state = EditorState.create({ doc: "alpha omega", extensions: [suggestionField] });
  state = state.update({
    changes: { from: 6, insert: "AI " },
    effects: setSuggestion.of({ from: 6, to: 9, original: "" }),
  }).state;
  assert.equal(acceptedDocument(state), "alpha omega");
});
