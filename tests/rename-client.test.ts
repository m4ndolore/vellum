import test from "node:test";
import assert from "node:assert/strict";
import { fileStem, folderOf, renamePlanText, slugForTitle, wikiTitle } from "../src/rename.ts";

test("wikiTitle reads plain and quoted frontmatter titles", () => {
  assert.equal(wikiTitle("---\ntitle: Jordan Avery\ntype: person\n---\n\nBody"), "Jordan Avery");
  assert.equal(wikiTitle('---\ntitle: "Mentel: Brian"\n---\n'), "Mentel: Brian");
  assert.equal(wikiTitle("---\ntitle: 'O''Neil'\n---\n"), "O'Neil");
  assert.equal(wikiTitle("# No frontmatter\n"), "");
});

test("slugForTitle follows the wiki's file names", () => {
  assert.equal(slugForTitle("Capt Jordan Avery"), "capt-jordan-avery");
  assert.equal(slugForTitle("PACAF (Pacific Air Forces)"), "pacaf-pacific-air-forces");
  assert.equal(slugForTitle("Café Société"), "cafe-societe");
  assert.equal(slugForTitle("  --  "), "");
});

test("path helpers", () => {
  assert.equal(fileStem("wiki/people/jordan-avery.md"), "jordan-avery");
  assert.equal(folderOf("wiki/people/jordan-avery.md"), "wiki/people");
});

test("the confirm text names the move and the pages that change", () => {
  const plan = {
    from: "wiki/people/jordan-avery.md",
    to: "wiki/people/jordan-avory.md",
    changed: ["index.md", "wiki/people/jordan-avory.md", "wiki/people/sam-rivers.md"],
  };
  const text = renamePlanText(plan, "Jordan Avery", "Jordan Avory");
  assert.match(text, /^Rename "Jordan Avery" to "Jordan Avory"\?/);
  assert.match(text, /wiki\/people\/jordan-avery\.md\n→ wiki\/people\/jordan-avory\.md/);
  assert.match(text, /also change on 2 pages:\nindex\.md\nwiki\/people\/sam-rivers\.md/);
  assert.match(renamePlanText({ ...plan, changed: [plan.to] }, "A", "A"), /^Move "A"\?[\s\S]*No other page links to it\./);
  const many = { ...plan, changed: Array.from({ length: 20 }, (_, i) => `wiki/p${i}.md`) };
  assert.match(renamePlanText(many, "A", "B"), /…and 8 more/);
});
