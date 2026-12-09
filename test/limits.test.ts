import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheFresh, hasModelLimit, LIMITS_TTL, modelLimitFull, scopedLimits } from "../src/limits.ts";

test("the plan's scoped weekly rows become named limits; the 5 h and 7 d windows are left out", () => {
  const usage = {
    rate_limits: {
      limits: [
        { kind: "session", percent: 74, resets_at: "2026-12-09T20:40:00+00:00", scope: null },
        { kind: "weekly_all", percent: 41, resets_at: "2026-12-15T02:00:00+00:00", scope: null },
        {
          kind: "weekly_scoped",
          percent: 67,
          percent_precise: 66.9,
          resets_at: "2026-12-15T02:00:00.470320+00:00",
          scope: { model: { id: null, display_name: "Fable" } },
        },
        { kind: "weekly_scoped", percent: 5, scope: { surface: { display_name: "Cowork" } } },
        { kind: "weekly_scoped", percent: 9, scope: null },
      ],
    },
  };
  assert.deepEqual(scopedLimits(usage), [
    { name: "Fable", pct: 66.9, resetsAt: Date.parse("2026-12-15T02:00:00Z") / 1000 },
    { name: "Cowork", pct: 5, resetsAt: null },
  ]);
  assert.deepEqual(scopedLimits(null), []);
  assert.deepEqual(scopedLimits({ rate_limits: { limits: "x" } }), []);
});

test("before a launch: only Fable reads limits; full means 95 % or more until the reset; cache lasts an hour", () => {
  assert.equal(hasModelLimit("fable"), true);
  assert.equal(hasModelLimit("claude-fable-5-2"), true);
  assert.equal(hasModelLimit("opus"), false);
  const now = 1_000_000;
  const fable = (pct: number, resetsAt: number | null = now + 86_400) => [{ name: "Fable", pct, resetsAt }];
  assert.equal(modelLimitFull(fable(100), "fable", now)?.pct, 100);
  assert.equal(modelLimitFull(fable(95), "claude-fable-5-2", now)?.pct, 95);
  assert.equal(modelLimitFull(fable(67), "fable", now), undefined);
  assert.equal(modelLimitFull(fable(100, now - 1), "fable", now), undefined, "reset passed");
  assert.equal(modelLimitFull(fable(100), "opus", now), undefined, "another model's limit");
  assert.equal(cacheFresh({ at: now - 600, limits: fable(100) }, now), true);
  assert.equal(cacheFresh({ at: now - LIMITS_TTL, limits: fable(100) }, now), false, "an hour old");
  assert.equal(cacheFresh({ at: now - 600, limits: fable(100, now - 60) }, now), false, "the limit reset since the reading");
  assert.equal(cacheFresh(undefined, now), false);
});
