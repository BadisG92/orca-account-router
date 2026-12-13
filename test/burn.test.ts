import assert from "node:assert/strict";
import { test } from "node:test";
import { burnAlertText, burnLabel, burnOf, mechanicalModel } from "../src/burn.ts";

const H = 3600;
const now = 2_000_000_000;
// One reading every 5 minutes, as acr tick takes them.
const series = (hours: number, pctAt: (h: number) => number | null) =>
  Array.from({ length: hours * 12 + 1 }, (_, i) => ({ ts: now - hours * H + i * 300, pct: pctAt(i / 12) }));

test("pace over 24 h and when the week runs out", () => {
  // 70 % → 94 % over 24 h: 24 points a day; 6 left → in 6 h; reset in 2 days: before it.
  const b = burnOf(
    series(24, (h) => 70 + h),
    94,
    now + 2 * 24 * H,
    now,
  );
  assert.deepEqual(b, { perDay: 24, exhaustAt: now + 6 * H, beforeReset: true });
  // Same pace, reset in 3 h: the week resets first.
  assert.equal(
    burnOf(
      series(24, (h) => 70 + h),
      94,
      now + 3 * H,
      now,
    )?.beforeReset,
    false,
  );
  // Nothing used: no exhaustion.
  assert.deepEqual(
    burnOf(
      series(24, () => 50),
      50,
      now + H,
      now,
    ),
    { perDay: 0, exhaustAt: null, beforeReset: false },
  );
  // Already full.
  assert.equal(
    burnOf(
      series(24, (h) => 76 + h),
      100,
      now + H,
      now,
    )?.exhaustAt,
    now,
  );
});

test("a weekly reset or a corrected stale reading is not counted as use; unknown readings are skipped", () => {
  // 90 → 97.9 until the reset at 8 h, then 0 → 16 over 16 h: 23.9 points used in 24 h (the drop is not use).
  const b = burnOf(
    series(24, (h) => (h < 8 ? 90 + h : h - 8)),
    16,
    now + 3 * 24 * H,
    now,
  );
  assert.equal(b?.perDay, 23.9);
  assert.equal(b?.beforeReset, false); // 84 left at 23.9/day: 3.5 days, the reset comes first (in 3)
  // Gaps (no reading) in the middle change nothing.
  assert.equal(
    burnOf(
      series(24, (h) => (h > 10 && h < 12 ? null : 70 + h)),
      94,
      null,
      now,
    )?.perDay,
    24,
  );
});

test("fewer than 2 hours of readings: unknown", () => {
  assert.equal(
    burnOf(
      series(1, (h) => 50 + h),
      51,
      null,
      now,
    ),
    null,
  );
  assert.equal(burnOf([], 50, null, now), null);
  // Over 2 h (but under 24 h), the pace is scaled to a day: 6 points in 3 h = 48/day.
  assert.equal(
    burnOf(
      series(3, (h) => 50 + 2 * h),
      56,
      null,
      now,
    )?.perDay,
    48,
  );
});

test("tasks marked mechanical go to Sonnet only on an account heading for the wall", () => {
  const wall = { perDay: 24, exhaustAt: now + 6 * H, beforeReset: true };
  assert.equal(mechanicalModel("opus", wall), "sonnet");
  assert.equal(mechanicalModel("claude-opus-5-5", wall), "sonnet");
  assert.equal(mechanicalModel("sonnet", wall), undefined);
  assert.equal(mechanicalModel("opus", { ...wall, beforeReset: false }), undefined);
  assert.equal(mechanicalModel("opus", null), undefined);
});

test("labels for the dashboard and Friday's message", () => {
  const wall = { perDay: 18.5, exhaustAt: now + 6 * H, beforeReset: true };
  assert.match(burnLabel(wall), /^18,5 %\/24 h, vide \S+ \d\d:\d\d \(\*\*avant la remise à zéro\*\*\)$/);
  assert.equal(burnLabel({ perDay: 0, exhaustAt: null, beforeReset: false }), "0 %/24 h");
  assert.equal(burnLabel(null), "–");
  const t = burnAlertText([{ id: "support", burn: wall, current: 86, resetAt: now + 2 * 24 * H }]);
  assert.match(
    t,
    /^\[acr\] Quota hebdo : au rythme des dernières 24 h, ce compte sera vide avant la remise à zéro : support \(86 %, 18,5 %\/24 h\) vide .* Préviens Badis\.$/,
  );
});
