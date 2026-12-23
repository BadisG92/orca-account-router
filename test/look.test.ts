// `acr look`: nothing is shown to Badis before someone opened it. Runs in a temporary ACR_HOME.
// The past case replayed here is q-9305bb (2026-12-20): a video whose hero had a third arm.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "acr-look-")));
const ACR = join(TMP, "acr");
process.env.ACR_HOME = ACR;
after(() => rmSync(TMP, { recursive: true, force: true }));

const { addEye, busiest, drawCode, framePlan, LOOK_TTL, LOOKS, makeLook, newCode, signedLook, signLook, sha256, zones } = await import(
  "../src/look.ts"
);
const { loadApprovals } = await import("../src/approvals.ts");

const CLI = join(import.meta.dirname, "../src/cli.ts");
const NOW = Math.floor(Date.now() / 1000);
const img = join(TMP, "nib.png");
const ref = join(TMP, "ref.png");
const clip = join(TMP, "clip.mp4");

const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
const acr = (...args: string[]) =>
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
    encoding: "utf8",
    cwd: TMP,
    env: { ...process.env, ACR_HOME: ACR, ORCA_TERMINAL_HANDLE: "", ACR_ROLE: "" },
  });
/** A look whose codes the test knows (a real one shows them only in the sheets). */
function look(files: string[], refs: string[] = [ref]) {
  const codes: string[] = [];
  const l = makeLook(files, refs, refs.length ? undefined : "rien à comparer", NOW, () => {
    codes.push(newCode());
    return codes[codes.length - 1];
  });
  addEye(l, () => ({ level: "correct", odd: [] })); // fresh-eye.test.ts
  return { l, codes };
}
const form = (codes: string[]) => ({ codes: codes.join(" "), compared: "visage, mains, arme, proportions", defects: "aucun", by: "t" });

before(() => {
  mkdirSync(ACR, { recursive: true });
  const account = { id: "x", label: "x", configDir: join(TMP, "claude"), role: "worker", models: ["*"], projects: ["*"] };
  writeFileSync(join(ACR, "accounts.json"), JSON.stringify({ version: 1, accounts: [account] }));
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=2001x901", "-frames:v", "1", img);
  ffmpeg("-f", "lavfi", "-i", "color=red@0.3:s=301x401,format=rgba", "-frames:v", "1", ref);
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=3", "-pix_fmt", "yuv420p", clip);
});

test("a picture nobody looked at is refused, with the commands to run; nothing is recorded", () => {
  for (const [cmd, to] of [
    ["ask", "--badis"],
    ["tell", "--badis"],
    ["ask", "--critical"],
    ["ask", "--detail=x"], // to Jarvis: shown on the phone all the same
  ]) {
    const r = acr(cmd, "Ce rendu te va ?", to, "--image", img);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /pas encore regardé : nib\.png/);
    assert.match(r.stderr, /acr look ".*nib\.png" --ref/);
  }
  assert.equal(loadApprovals().length, 0);
  assert.deepEqual(readdirSync(join(ACR, "question-media")), []); // the frozen copies went too
});

test("once every sheet was opened it goes, and Badis reads what was compared and what is left", () => {
  const { l, codes } = look([img]);
  assert.equal(l.sheets.length, 3); // beside the reference, then its two zones at real size
  const left = { ...form(codes), defects: "main gauche floue" };
  assert.throws(() => signLook(l.id, left, NOW), /il reste des défauts : corrige/);
  signLook(l.id, { ...left, reason: "ébauche" }, NOW);
  const r = acr("ask", "Ce rendu te va ?", "--badis", "--image", img, "--detail", `Contexte.${"x".repeat(5980)}`);
  assert.equal(r.status, 0, r.stderr);
  const a = loadApprovals().find((x) => x.id === r.stdout.trim());
  assert.match(
    a?.detail ?? "",
    /^Contexte\.x+\n\n\*\*Contrôle avant envoi\*\* \(nib\.png\) : comparé à ref\.png .* défauts restants : main gauche floue \(montré quand même : ébauche\)\.\n\*\*Relecteur neuf\*\* : niveau « correct »\.$/,
  );
});

test("a file rendered again after its look is refused", () => {
  const other = join(TMP, "again.png");
  writeFileSync(other, readFileSync(img));
  assert.ok(signedLook(sha256(other), NOW)); // same content, other name: looked at
  ffmpeg("-f", "lavfi", "-i", "testsrc2=s=400x300", "-frames:v", "1", other);
  assert.equal(signedLook(sha256(other), NOW), undefined);
  assert.equal(signedLook(sha256(img), NOW + LOOK_TTL + 1), undefined);
});

test("a form filled without opening the sheets is refused, and three wrong tries close it", () => {
  const { l, codes } = look([clip]);
  assert.throws(() => signLook(l.id, form(codes.slice(1)), NOW), /code\(s\) donné/);
  assert.throws(() => signLook(l.id, { ...form(codes), compared: "ok" }, NOW), /--compared/);
  assert.throws(() => signLook(l.id, { ...form(codes), defects: " " }, NOW), /--defects/);
  assert.throws(() => signLook(l.id, form(codes.map(() => "AAAA")), NOW), /À ouvrir : .*01\.jpg/);
  assert.throws(() => signLook(l.id, form([...codes, "AAAA"]), NOW), /un code en trop/);
  assert.throws(() => signLook(l.id, form(codes), NOW), /trop d'essais/);
  assert.equal(readFileSync(join(LOOKS, l.id, "look.json"), "utf8").includes(codes[0]), false); // not readable from the file
  assert.throws(() => signLook("../../x", form(codes), NOW), /contrôle inconnu/);
});

test("odd sizes and tiny pictures make sheets too", () => {
  for (const [size, n] of [
    ["1201x463", 3],
    ["701x1999", 3],
    ["33x21", 1],
  ] as const) {
    const odd = join(TMP, `odd-${size}.jpg`);
    ffmpeg("-f", "lavfi", "-i", `testsrc=s=${size}`, "-frames:v", "1", "-pix_fmt", "yuvj420p", odd);
    assert.equal(look([odd], []).l.sheets.length, n, size);
  }
});

test("a sound longer than the picture, one picture a second, a photo turned by its EXIF", () => {
  const voice = join(TMP, "voice.mp4");
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=d=4", "-pix_fmt", "yuv420p", voice);
  const slow = join(TMP, "slow.mp4");
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=320x180:r=1:d=3", "-pix_fmt", "yuv420p", slow);
  for (const f of [voice, slow]) assert.ok(look([f]).l.sheets.length >= 4, f);
  // JPEG with an EXIF block holding only Orientation = 6 (turned a quarter).
  const flatJpg = join(TMP, "flat.jpg");
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=1600x1000", "-frames:v", "1", "-pix_fmt", "yuvj420p", flatJpg);
  const exif = Buffer.from("ffe1002245786966000049492a000800000001001201030001000000060000000000" + "0000", "hex");
  const turned = join(TMP, "turned.jpg");
  const jpg = readFileSync(flatJpg);
  writeFileSync(turned, Buffer.concat([jpg.subarray(0, 2), exif, jpg.subarray(2)]));
  const sheet = look([turned], []).l.sheets[0].path;
  const [w, h] = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", sheet], {
    encoding: "utf8",
  })
    .trim()
    .split(",")
    .map(Number);
  assert.ok(h > w, `${w}x${h}`);
});

test("the command says what to open, and wants a reference or a reason", () => {
  assert.match(acr("look", img).stderr, /--ref .* ou --no-ref/);
  assert.match(acr("look", img, "--ref", img).stderr, /la référence est le fichier lui-même/);
  const r = acr("look", clip, "--no-ref", "premier essai");
  assert.equal(r.status, 0, r.stderr);
  const sheets = [...r.stdout.matchAll(/^ {2}(\S+\.jpg) /gm)].map((m) => m[1]);
  assert.equal(sheets.length, 5); // 12 frames on two sheets, the busiest second, then four large frames on two
  for (const s of sheets) assert.ok(existsSync(s));
});

test("sheets: zones cover the picture, frames cover the video", () => {
  assert.deepEqual(zones(500, 300), []);
  assert.equal(zones(1200, 500).length, 2);
  for (const [w, h] of [
    [2001, 901],
    [1290, 2796],
    [9000, 6000],
  ]) {
    const z = zones(w, h);
    assert.ok(z.length <= 6);
    assert.equal(
      z.reduce((s, r) => s + r.w * r.h, 0),
      w * h,
    );
  }
  const changes = [0, 1, 2, 3, 4].map((t) => ({ t, score: t === 3 ? 0.5 : 0.1 }));
  assert.equal(busiest(changes, 1), 3);
  for (const d of [0.1, 3, 12.5, 60]) {
    const p = framePlan(d, true);
    assert.ok(p.step * p.cols * p.rows * p.sheets >= d - 1e-6 && p.sheets <= 5);
  }
  assert.equal(drawCode("A3").toString("latin1", 0, 13), "P5 78 54 255\n");
});

const past = join(homedir(), "Projects/ink-slayer-etats/nib-mort-traits/essai-sprites3/film-sp3.mp4");
test("the real past case (q-9305bb, third arm): refused as it was sent", { skip: !existsSync(past) }, () => {
  const r = acr("ask", "Mort de Nib : on la garde ?", "--badis", "--video", past);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /pas encore regardé : film-sp3\.mp4/);
});
