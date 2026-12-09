import assert from "node:assert/strict";
import { test } from "node:test";
import { accountAt, fableReply, tallyFable } from "../src/fable.ts";

const line = (o: Record<string, unknown>) =>
  JSON.stringify({
    type: "assistant",
    sessionId: "s1",
    requestId: "r1",
    timestamp: "2026-12-09T20:00:00.000Z",
    message: {
      id: "m1",
      model: "claude-fable-5-2",
      usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 40 },
    },
    ...o,
  });

test("a Fable reply counts input, cache writes and output; cache reads apart", () => {
  const r = fableReply(line({}));
  assert.equal(r?.tokens, 150);
  assert.equal(r?.cacheRead, 5000);
  assert.equal(r?.session, "s1");
  assert.equal(fableReply(line({ message: { id: "m", model: "claude-opus-5-5", usage: {} } })), undefined);
  assert.equal(fableReply("{not json"), undefined);
});

test("a session moved between accounts is counted on the one running it at the time", () => {
  const spans = [
    { account: "perso", first: 1000, last: 2000 },
    { account: "support", first: 5000, last: 9000 },
  ];
  assert.equal(accountAt(spans, 1500), "perso");
  assert.equal(accountAt(spans, 6000), "support");
  assert.equal(accountAt(spans, 3500), "perso"); // between spans: the latest started before
  assert.equal(accountAt(spans, 100), undefined);
  assert.equal(accountAt(undefined, 100), undefined);
});

test("each account sums its week once per reply, nothing before its week started", () => {
  const at = Date.parse("2026-12-09T20:00:00.000Z") / 1000;
  const r = fableReply(line({}));
  assert.ok(r);
  const seen = new Map([["s1", [{ account: "perso", first: at - 60, last: at + 60 }]]]);
  const weeks = tallyFable(
    [r, r, { ...r, id: "m2:r2", at: at - 10 * 86400 }],
    seen,
    new Map([
      ["perso", at - 86400],
      ["badis", at - 86400],
    ]),
    new Map([["perso", at - 60]]),
  );
  assert.deepEqual(weeks.get("perso"), { tokens: 150, cacheRead: 5000, replies: 1, since: at - 60 });
  assert.deepEqual(weeks.get("badis"), { tokens: 0, cacheRead: 0, replies: 0, since: at - 86400 });
});
