import assert from "node:assert/strict";
import { test } from "node:test";
import { scopedLimits } from "../src/limits.ts";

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
