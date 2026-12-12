import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

// Stub browser storage before importing the module under test.
const lsStore = new Map();
globalThis.localStorage = {
  getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
  setItem: (k, v) => { lsStore.set(k, String(v)); },
  removeItem: (k) => { lsStore.delete(k); },
  clear: () => lsStore.clear(),
};

const draft = await import("../src/characterDraft.ts");

beforeEach(() => {
  lsStore.clear();
});

describe("character draft account isolation", () => {
  it("keeps drafts of different accounts apart", () => {
    draft.saveCharDraft({ name: "Alice" }, "acct-1");
    draft.saveCharDraft({ name: "Bob" }, "acct-2");
    assert.deepEqual(draft.loadCharDraft("acct-1"), { name: "Alice" });
    assert.deepEqual(draft.loadCharDraft("acct-2"), { name: "Bob" });
    assert.ok(lsStore.has("open-tavern-char-draft:acct-1"));
    assert.ok(lsStore.has("open-tavern-char-draft:acct-2"));
  });

  it("never reads or writes the legacy key while signed in", () => {
    lsStore.set(draft.CHAR_DRAFT_KEY, JSON.stringify({ name: "Legacy" }));
    assert.deepEqual(draft.loadCharDraft("acct-1"), {}, "legacy draft must not surface");
    draft.saveCharDraft({ name: "Scoped" }, "acct-1");
    assert.equal(
      lsStore.get(draft.CHAR_DRAFT_KEY),
      JSON.stringify({ name: "Legacy" }),
      "signed-in save must not touch the legacy key",
    );
    assert.deepEqual(draft.loadCharDraft("acct-1"), { name: "Scoped" });
  });

  it("clear only removes the caller's own draft", () => {
    draft.saveCharDraft({ name: "Alice" }, "acct-1");
    draft.saveCharDraft({ name: "Bob" }, "acct-2");
    draft.clearCharDraft("acct-1");
    assert.deepEqual(draft.loadCharDraft("acct-1"), {});
    assert.deepEqual(draft.loadCharDraft("acct-2"), { name: "Bob" });
  });

  it("keeps legacy key behavior when no account is given", () => {
    draft.saveCharDraft({ name: "Legacy" });
    assert.equal(lsStore.get(draft.CHAR_DRAFT_KEY), JSON.stringify({ name: "Legacy" }));
    assert.deepEqual(draft.loadCharDraft(), { name: "Legacy" });
    assert.deepEqual(draft.loadCharDraft("acct-1"), {});
  });
});