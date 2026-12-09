import assert from "node:assert/strict";
import { test } from "node:test";
import { factsAction } from "../src/facts.ts";

test("slow facts: used while fresh, refreshed behind while recent, awaited when old", () => {
  assert.equal(factsAction(0), "use");
  assert.equal(factsAction(2999), "use");
  assert.equal(factsAction(3000), "refresh");
  assert.equal(factsAction(59_999), "refresh");
  assert.equal(factsAction(60_000), "wait");
  assert.equal(factsAction(-5), "wait"); // clock set back
});
