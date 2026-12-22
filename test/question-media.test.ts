// The media of a question open for as long as it matters: `acr ask` keeps a frozen copy. Everything
// runs in a temporary ACR_HOME (read when store.ts loads: set before importing), never in ~/.acr.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { Approval } from "../src/approvals.ts";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "acr-question-media-")));
const ACR = join(TMP, "acr");
process.env.ACR_HOME = ACR;
after(() => rmSync(TMP, { recursive: true, force: true }));

const { APPROVALS_FILE, loadApprovals } = await import("../src/approvals.ts");
const { brokenMedia, COPY_TTL, freezeMedia, openPath, QUESTION_MEDIA, sweepCopies } = await import("../src/question-media.ts");
const { saveLook, sha256 } = await import("../src/look.ts");
const { buildSnapshot } = await import("../src/snapshot.ts");
const { MEDIA_FILE, refreshMedia } = await import("../src/media-refresh.ts");

const CLI = join(import.meta.dirname, "../src/cli.ts");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const WORK = join(TMP, "agent");
const NOW = 2_000_000_000;

beforeEach(() => {
  rmSync(ACR, { recursive: true, force: true });
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(ACR, { recursive: true });
  mkdirSync(join(WORK, "a"), { recursive: true });
  mkdirSync(join(WORK, "b"), { recursive: true });
  const account = { id: "x", label: "x", configDir: join(TMP, "claude"), role: "worker", models: ["*"], projects: ["*"] };
  writeFileSync(join(ACR, "accounts.json"), JSON.stringify({ version: 1, accounts: [account] }));
});

function acr(...args: string[]) {
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
    encoding: "utf8",
    cwd: WORK,
    env: { PATH: process.env.PATH ?? "", HOME: TMP, ACR_HOME: ACR },
  });
}

/** These files were looked at (look.test.ts covers the look itself). */
function looked(...paths: string[]) {
  const files = paths.map((path) => ({ path, sha256: sha256(path) }));
  const at = Math.floor(Date.now() / 1000);
  const signed = { at, by: "t", compared: "tout", defects: "aucun" };
  saveLook({ id: "l-00000a", at, files, refs: [], noRef: "test", sheets: [], tries: 0, signed });
}

/** Ask Badis with these flags; the recorded question and what was printed on stderr. */
function ask(...flags: string[]): { a: Approval; stderr: string } {
  looked(...flags.filter((f) => f.startsWith("/")));
  const r = acr("ask", "Ce rendu ?", "--badis", ...flags);
  assert.equal(r.status, 0, r.stderr);
  const a = loadApprovals().find((x) => x.id === r.stdout.trim());
  assert.ok(a);
  return { a, stderr: r.stderr };
}

const shown = () => buildSnapshot([], [], [], new Set(), NOW, undefined).approvals;
const save = (list: Partial<Approval>[]) => writeFileSync(APPROVALS_FILE, JSON.stringify(list));

test("original deleted: the phone and the gallery still open the picture and the video, under their own names", async () => {
  // Two pictures of the same name, from two folders.
  const [img, img2, mp4] = [join(WORK, "a", "board.png"), join(WORK, "b", "board.png"), join(WORK, "a", "clip.mp4")];
  writeFileSync(img, PNG);
  writeFileSync(img2, Buffer.concat([PNG, Buffer.from("2")]));
  writeFileSync(mp4, "video bytes");
  const { a } = ask("--image", img, "--image", img2, "--video", mp4);
  assert.deepEqual(a.images, [img, img2]); // the original paths stay recorded
  assert.equal(a.videos?.[0].path, mp4);
  rmSync(WORK, { recursive: true });
  mkdirSync(WORK);

  const [q] = shown();
  assert.deepEqual(readFileSync(q.images?.[0] ?? ""), PNG);
  assert.equal(readFileSync(q.images?.[1] ?? "").length, PNG.length + 1);
  assert.deepEqual(
    q.images?.map((p) => basename(p)),
    ["board.png", "board.png"],
  );
  assert.equal(readFileSync(q.videos?.[0].path ?? "", "utf8"), "video bytes");
  assert.equal(basename(q.videos?.[0].path ?? ""), "clip.mp4");
  assert.equal("copies" in q, false); // nothing new in what the app receives

  await refreshMedia();
  const index = JSON.parse(readFileSync(MEDIA_FILE, "utf8"));
  assert.deepEqual(index.items.map((i: { name: string }) => i.name).sort(), ["board.png", "board.png", "clip.mp4"]);
  for (const i of index.items) assert.ok(existsSync(index.files[i.id].path));
});

test("original rewritten in place: what was asked about is what is shown, with its recorded size", () => {
  const mp4 = join(WORK, "clip.mp4");
  writeFileSync(mp4, "first render");
  const { a } = ask("--video", mp4);
  writeFileSync(mp4, "second render, longer");
  const v = shown()[0].videos?.[0];
  assert.equal(readFileSync(v?.path ?? "", "utf8"), "first render");
  assert.equal(v?.size, "first render".length);
  // The same file asked about again gets its own copy, so its own id on the phone.
  const again = ask("--video", mp4).a;
  assert.notEqual(again.copies?.[mp4], a.copies?.[mp4]);
  assert.equal(again.videos?.[0].size, "second render, longer".length);
});

test("copy failure: the question is sent all the same, with the original path", () => {
  const img = join(WORK, "board.png");
  writeFileSync(img, PNG);
  writeFileSync(QUESTION_MEDIA, "a file where the folder should be");
  const { a, stderr } = ask("--image", img);
  assert.match(stderr, /no copy of .*board\.png/);
  assert.equal(a.copies, undefined);
  assert.deepEqual(shown()[0].images, [img]);
});

test("copy failure: a copy that stops half-way leaves nothing behind", () => {
  const img = join(WORK, "board.png");
  writeFileSync(img, PNG);
  const r = freezeMedia([img], QUESTION_MEDIA, (_from, to) => {
    writeFileSync(to, "half");
    throw new Error("disk full");
  });
  assert.deepEqual(r.copies, {});
  assert.equal(r.failed[0].path, img);
  assert.deepEqual(readdirSync(QUESTION_MEDIA), []);
});

test("a refused question leaves no copy", () => {
  const img = join(WORK, "board.png");
  writeFileSync(img, PNG);
  looked(img);
  const r = acr("ask", "Ce rendu ?", "--badis", ...Array(5).fill(["--image", img]).flat());
  assert.match(r.stderr, /at most 4 images/);
  assert.deepEqual(readdirSync(QUESTION_MEDIA), []);
});

test("clean-up: only copies of questions closed for 30 days, and only files acr created", () => {
  const img = join(WORK, "board.png");
  writeFileSync(img, PNG);
  const copies = () => freezeMedia([img]).copies;
  const old = NOW - COPY_TTL - 1;
  const base = { at: NOW - 90 * 86400, project: "p", terminal: "t", question: "q", options: [], critical: false, images: [img] };
  const foreign = join(TMP, "foreign.png");
  const stranger = join(QUESTION_MEDIA, "notes.png");
  const outside = join(TMP, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(foreign, PNG);
  writeFileSync(join(outside, "board.png"), PNG);
  const list = [
    { ...base, id: "pending", status: "pending", copies: copies() },
    { ...base, id: "recent", status: "answered", answeredAt: NOW - COPY_TTL + 60, copies: copies() },
    { ...base, id: "answered", status: "answered", answeredAt: old, copies: copies() },
    { ...base, id: "withdrawn", status: "withdrawn", answeredAt: old, copies: copies() },
    { ...base, id: "info-read", kind: "info", status: "read", readAt: old, copies: copies() },
    { ...base, id: "info-read-late", kind: "info", status: "read", readAt: NOW - 60, copies: copies() },
    { ...base, id: "info-unread", kind: "info", status: "unread", at: NOW - 20 * 86400, copies: copies() },
    { ...base, id: "outside", status: "answered", answeredAt: old, copies: { [img]: foreign } },
    { ...base, id: "stranger", status: "answered", answeredAt: old, copies: { [img]: stranger } },
    { ...base, id: "link", status: "answered", answeredAt: old, copies: { [img]: join(QUESTION_MEDIA, "0".repeat(16), "board.png") } },
  ] as Approval[];
  writeFileSync(stranger, PNG);
  symlinkSync(outside, join(QUESTION_MEDIA, "0".repeat(16)));
  const copyOf = (id: string) => list.find((a) => a.id === id)?.copies?.[img] ?? "";
  save(list);

  assert.equal(sweepCopies(NOW), 3);
  const gone = ["answered", "withdrawn", "info-read"];
  for (const a of list) assert.equal(existsSync(copyOf(a.id)), !gone.includes(a.id), a.id);
  for (const id of gone) assert.equal(existsSync(dirname(copyOf(id))), false, `${id}: its folder goes too`);
  const after = loadApprovals();
  assert.equal(after.length, list.length); // the questions themselves stay
  for (const id of gone) {
    const a = after.find((x) => x.id === id) as Approval;
    assert.equal(a.copies, undefined);
    assert.equal(openPath(a, img), img); // back to the original
  }
  assert.equal(sweepCopies(NOW), 0);
});

test("acr ask warns about pending questions whose media no longer opens", () => {
  const [gone, rewritten, kept] = ["gone.png", "rewritten.mp4", "kept.png"].map((n) => join(WORK, n));
  writeFileSync(rewritten, "a longer second render");
  writeFileSync(kept, PNG);
  const base = { at: NOW, project: "ink", terminal: "t", question: "q", options: [], critical: false, status: "pending" };
  const video = { path: rewritten, size: 5, duration: null, width: null, height: null, poster: null };
  save([
    { ...base, id: "q-gone", images: [gone] },
    { ...base, id: "q-rewritten", videos: [video] },
    { ...base, id: "q-kept", images: [kept] },
    { ...base, id: "q-closed", images: [gone], status: "answered" },
  ] as Approval[]);
  assert.deepEqual(brokenMedia(loadApprovals()), [
    { id: "q-gone", project: "ink", path: gone, why: "deleted" },
    { id: "q-rewritten", project: "ink", path: rewritten, why: "rewritten since" },
  ]);
  const { stderr } = ask();
  assert.match(stderr, /warning: q-gone \(ink\).*gone\.png.*deleted/);
  assert.match(stderr, /warning: q-rewritten \(ink\).*rewritten\.mp4.*rewritten/);
  assert.doesNotMatch(stderr, /q-kept|q-closed/);
});
