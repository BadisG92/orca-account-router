import assert from "node:assert/strict";
import { test } from "node:test";
import { HEARTBEAT, MIN_INTERVAL, shouldPush } from "../src/publish.ts";

test("pushes the first time and when forced", () => {
  assert.ok(shouldPush("h", {}, 1000));
  assert.ok(shouldPush("h", { lastHash: "h", lastPush: 999 }, 1000, true));
});

test("a change waits for the minimum interval", () => {
  assert.equal(shouldPush("new", { lastHash: "old", lastPush: 1000 }, 1000 + MIN_INTERVAL - 1), false);
  assert.ok(shouldPush("new", { lastHash: "old", lastPush: 1000 }, 1000 + MIN_INTERVAL));
});

test("no change: only the hourly heartbeat", () => {
  assert.equal(shouldPush("h", { lastHash: "h", lastPush: 1000 }, 1000 + HEARTBEAT - 1), false);
  assert.ok(shouldPush("h", { lastHash: "h", lastPush: 1000 }, 1000 + HEARTBEAT));
});
