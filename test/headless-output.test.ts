import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { headlessText, TURN_SEPARATOR } from "../src/launch.ts";

// Real `claude -p --output-format json` outputs (Claude Code 2.1.353, haiku), ids removed.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("headless text: a run with a background task gives every turn, in order", () => {
  assert.equal(headlessText(fixture("claude-json-bg.json")), `started${TURN_SEPARATOR}done-bg`);
});

test("headless text: a single-turn run (no earlier_results) gives its result", () => {
  assert.equal(headlessText(fixture("claude-json-hi.json")), "Hi! How can I help?");
});

test("headless text: what is not Claude Code's JSON is returned as is", () => {
  assert.equal(headlessText("  plain text answer\n"), "plain text answer");
  assert.equal(headlessText('{"result": '), '{"result":');
  assert.equal(headlessText('{"type":"result"}'), '{"type":"result"}');
  assert.equal(headlessText("[1,2]"), "[1,2]");
});

test("headless text: non-string or empty earlier turns are skipped", () => {
  assert.equal(headlessText(JSON.stringify({ result: "end", earlier_results: ["a", 3, "", null] })), `a${TURN_SEPARATOR}end`);
});
