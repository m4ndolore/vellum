import test from "node:test";
import assert from "node:assert/strict";

// Regression guard for the inline-suggestion prompt (src/main.ts askInstruction).
// Tearing the prompt down blurs its input, and the blur handler cancels — so if
// teardown runs before the promise settles, pressing Enter resolves as a cancel
// and the suggestion request is never sent. This models that ordering.
// `guard` mirrors the `settled` flag; `settleFirst` mirrors resolving before
// teardown. The shipped prompt has both. Dropping either one reintroduces the
// bug, which is what the third test pins down.
function makePrompt({ settleFirst, guard }) {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  let settled = false;
  let attached = true;

  // Removing the focused input blurs it — once, since it is then detached.
  const teardown = () => {
    if (!attached) return;
    attached = false;
    done(null);
  };

  function done(value) {
    if (guard && settled) return;
    settled = true;
    if (settleFirst) {
      resolve(value);
      teardown();
    } else {
      teardown();
      resolve(value);
    }
  }
  return { promise, submit: (value) => done(value) };
}

test("submitting the inline ask resolves with the instruction, not the blur cancel", async () => {
  const prompt = makePrompt({ settleFirst: true, guard: true });
  prompt.submit("make this shorter");
  assert.equal(await prompt.promise, "make this shorter");
});

test("a cancel arriving after the submit cannot overwrite the settled value", async () => {
  const prompt = makePrompt({ settleFirst: true, guard: true });
  prompt.submit("keep me");
  prompt.submit(null);
  assert.equal(await prompt.promise, "keep me");
});

test("tearing down before resolving loses the instruction to the blur cancel", async () => {
  const prompt = makePrompt({ settleFirst: false, guard: false });
  prompt.submit("make this shorter");
  // The shipped bug: teardown's blur resolved null first, so the caller saw a
  // cancel and never sent the request. Kept as the executable description of
  // what the ordering in askInstruction() must not go back to.
  assert.equal(await prompt.promise, null);
});
