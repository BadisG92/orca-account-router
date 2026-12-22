// Usage readings merged per window (pure, no files).
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { effectivePct } from "../src/pick.ts";
import { manualResetAt, mergeReadings, readUsage } from "../src/store.ts";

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

// 2026-12-12: contact's idle Fable session kept showing its 10 December figures (week 39 %, no
// 5-hour window) while its other sessions had reported 74 %: contact looked half empty.
test("mergeReadings: a stale lower weekly figure never hides a higher one of the same week, however old", () => {
  const now = 100_000;
  const opus = {
    rate_limits: {
      five_hour: { used_percentage: 100, resets_at: now - 25_000 },
      seven_day: { used_percentage: 74, resets_at: now + 86400 },
    },
    ts: now - 30_000,
  };
  const idleFable = { rate_limits: { seven_day: { used_percentage: 39, resets_at: now + 86400 } }, ts: now - 10 };
  const u = mergeReadings([opus, idleFable], now);
  assert.deepEqual(u?.sevenDay, { usedPct: 74, resetsAt: now + 86400 });
  assert.equal(u?.ts, now - 10);
  // A week that has reset is gone.
  assert.equal(
    mergeReadings([{ rate_limits: { seven_day: { used_percentage: 99, resets_at: now - 1 } }, ts: now - 100 }], now)?.sevenDay,
    undefined,
  );
  assert.equal(mergeReadings([], now), undefined);
});

test("mergeReadings: a 5-hour window past its reset is known and empty, not unknown", () => {
  const now = 100_000;
  const old = { rate_limits: { five_hour: { used_percentage: 100, resets_at: now - 25_000 } }, ts: now - 30_000 };
  const older = { rate_limits: { five_hour: { used_percentage: 60, resets_at: now - 40_000 } }, ts: now - 45_000 };
  const five = mergeReadings([older, old], now)?.fiveHour;
  assert.deepEqual(five, { usedPct: 100, resetsAt: now - 25_000 }); // the last window, expired
  assert.equal(effectivePct(five, now), 0);
  // A live window wins over an expired one.
  const live = { rate_limits: { five_hour: { used_percentage: 12, resets_at: now + 600 } }, ts: now - 60 };
  assert.deepEqual(mergeReadings([old, live], now)?.fiveHour, { usedPct: 12, resetsAt: now + 600 });
  // No 5-hour reading at all stays unknown.
  assert.equal(
    mergeReadings([{ rate_limits: { seven_day: { used_percentage: 10, resets_at: now + 9 } }, ts: now }], now)?.fiveHour,
    undefined,
  );
});

test("readUsage: an idle session's redrawn reading dates from when its figures last changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-usage-"));
  const sid = "49155ba9-651c-4bdf-aa84-46164c7bf38b";
  const rl = { seven_day: { used_percentage: 39, resets_at: 2_000_000_000 } };
  const snap = join(dir, ".acr-usage.json");
  writeFileSync(snap, JSON.stringify({ rate_limits: rl, model: "claude-fable-5-2", session_id: sid, ts: 1_900_000_000 }));
  writeFileSync(`${snap}.${sid}.last`, JSON.stringify(rl));
  utimesSync(`${snap}.${sid}.last`, 1_899_000_000, 1_899_000_000);
  assert.equal(readUsage(dir, 1_900_000_100)?.ts, 1_899_000_000);
  // Figures that differ from the key file (it lags): the redraw time is kept.
  writeFileSync(`${snap}.${sid}.last`, JSON.stringify({ seven_day: { used_percentage: 38, resets_at: 2_000_000_000 } }));
  assert.equal(readUsage(dir, 1_900_000_100)?.ts, 1_900_000_000);
});

test("manualResetAt: a big weekly drop with the same reset date is a used reset, small or old ones are not", () => {
  const seven = (pct: number, resets_at = 9_000_000) => ({ used_percentage: pct, resets_at });
  const week = (ts: number, pct: number, resets_at?: number) => ({
    ts,
    rate_limits: { five_hour: { used_percentage: 0, resets_at: ts + 600 }, seven_day: seven(pct, resets_at) },
  });
  assert.equal(manualResetAt([week(100, 97), week(200, 100), week(300, 0)]), 300);
  assert.equal(manualResetAt([week(300, 0), week(200, 100), week(400, 3)]), 300); // whatever the order in the file
  assert.equal(manualResetAt([week(100, 40), week(200, 38), week(300, 41)]), undefined); // answers out of order
  assert.equal(manualResetAt([week(100, 100), week(200, 0, 9_600_000)]), undefined); // the usual weekly reset
  assert.equal(manualResetAt([week(100, 30), { ts: 200, rate_limits: { seven_day: seven(14) } }]), undefined); // an idle session whose 5-hour window ended
  assert.equal(manualResetAt([]), undefined);
});
