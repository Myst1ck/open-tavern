import assert from "node:assert/strict";
import { it } from "node:test";

it("navigates tabs with wrapping, Home and End; ignores other keys", async () => {
  const { nextTabIndex } = await import("../src/tab-navigation.ts");
  for (const [index, key, expected] of [
    [0, "ArrowRight", 1],
    [3, "ArrowRight", 0],
    [0, "ArrowLeft", 3],
    [2, "ArrowLeft", 1],
    [2, "Home", 0],
    [1, "End", 3],
    [1, "Enter", null],
  ]) {
    assert.equal(nextTabIndex(index, 4, key), expected, key);
  }
});
