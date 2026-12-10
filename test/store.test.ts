// Usage readings merged per window (pure, no files).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeReadings, WEEK_READING_AGE } from "../src/store.ts";

// 2026-12-10: a `claude -p` automation on the support account reported no 5-hour window and
// overwrote the 17 % an agent's session had reported: support showed « 5h None% ».
test("mergeReadings: a reading without the 5-hour window does not hide the one another session reported", () => {
  const now = 10_000;
  const agent = {
    rate_limits: { five_hour: { used_percentage: 17, resets_at: now + 3000 }, seven_day: { used_percentage: 92, resets_at: now + 9000 } },
    ts: now - 600,
  };
  const automation = { rate_limits: { seven_day: { used_percentage: 83, resets_at: now + 9000 } }, ts: now - 60 };
  assert.deepEqual(mergeReadings([agent, automation], now), {
    fiveHour: { usedPct: 17, resetsAt: now + 3000 },
    sevenDay: { usedPct: 92, resetsAt: now + 9000 }, // the highest use of the same week
    ts: now - 60,
  });
});

test("mergeReadings: reset windows and old weekly readings are left out, the newest reading always counts", () => {
  const now = 100_000;
  const expired = { rate_limits: { five_hour: { used_percentage: 80, resets_at: now - 1 } }, ts: now - 100 };
  const oddOld = { rate_limits: { seven_day: { used_percentage: 99, resets_at: now + 86400 } }, ts: now - WEEK_READING_AGE - 1 };
  const idleNewest = { rate_limits: { seven_day: { used_percentage: 40, resets_at: now + 86400 } }, ts: now - 2 * WEEK_READING_AGE };
  assert.deepEqual(mergeReadings([expired, oddOld], now), { fiveHour: undefined, sevenDay: undefined, ts: now - 100 });
  // An account idle for half a day keeps its last weekly figure.
  assert.deepEqual(mergeReadings([idleNewest], now)?.sevenDay, { usedPct: 40, resetsAt: now + 86400 });
  assert.equal(mergeReadings([], now), undefined);
});
