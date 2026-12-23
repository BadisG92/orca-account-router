// The fresh eye of `acr look`: someone without context says what looks odd, the author answers.
// The two answers replayed here are real ones (2026-12-23, Opus): a visual Badis refused (q-994885)
// and one he accepted (q-ee6e8f). No model is called: `claude` is a stub.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Approval } from "../src/approvals.ts";
import type { Eye } from "../src/fresh-eye.ts";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "acr-eye-")));
const ACR = join(TMP, "acr");
process.env.ACR_HOME = ACR;
after(() => rmSync(TMP, { recursive: true, force: true }));

const { freshEye, parseEye } = await import("../src/fresh-eye.ts");
const { addEye, condemned, eyeImages, lookNote, makeLook, newCode, sha256, signLook } = await import("../src/look.ts");
const { lookApproved } = await import("../src/freeze.ts");
const { loadApprovals, updateApprovals } = await import("../src/approvals.ts");

const CLI = join(import.meta.dirname, "../src/cli.ts");
const NOW = Math.floor(Date.now() / 1000);

const REFUSED = {
  niveau: "amateur",
  bizarre: [
    "Planche 1, vue de dos et salut : le corps est troué et déchiré aux épaules et à l'aisselle, on voit du noir à travers.",
    "Planche 1, bras croisés : les avant-bras se traversent, les mains pendent comme des moignons.",
    "Visages vides et peu attachants : yeux blancs sans pupille, presque pas de bouche.",
  ],
};
const ACCEPTED = {
  niveau: "correct",
  bizarre: [
    "Image de groupe : Bom est agrandi, ses contours sont plus épais et plus flous que ceux des autres.",
    "Planche de Bom : les personnages sont petits, avec un grand vide au-dessus sous le titre.",
  ],
};
const output = (answer: unknown) => `{"type":"system"}\n${JSON.stringify({ type: "result", structured_output: answer })}\n`;

const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
let n = 0;
/** A look at a new picture, with known codes and the given answer of the fresh eye. */
function look(answer: unknown) {
  const img = join(TMP, `p${++n}.png`);
  ffmpeg("-f", "lavfi", "-i", `testsrc=s=${300 + n}x200`, "-frames:v", "1", img);
  const codes: string[] = [];
  const l = makeLook([img], [], "essai", NOW, () => {
    codes.push(newCode());
    return codes[codes.length - 1];
  });
  addEye(l, () => parseEye(output(answer)));
  return { l, img, form: { codes: codes.join(" "), compared: "visage, mains, arme, proportions", defects: "aucun", by: "t" } };
}
const acr = (...args: string[]) =>
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
    encoding: "utf8",
    cwd: TMP,
    env: { ...process.env, ACR_HOME: ACR, ORCA_TERMINAL_HANDLE: "", ACR_ROLE: "" },
  });

before(() => {
  mkdirSync(ACR, { recursive: true });
  const account = { id: "x", label: "x", configDir: join(TMP, "claude"), role: "worker", models: ["*"], projects: ["*"] };
  writeFileSync(join(ACR, "accounts.json"), JSON.stringify({ version: 1, accounts: [account] }));
});

test("the refused past case (q-994885): « amateur » cannot be signed, so it never reaches Badis", () => {
  const { l, img, form } = look(REFUSED);
  const answers = REFUSED.bizarre.map(() => "reste : c'est un premier essai de technique");
  const honest = { ...form, defects: "corps troué", reason: "ébauche", answers };
  assert.throws(() => signLook(l.id, honest, NOW), /juge ce visuel « amateur »[\s\S]*troué et déchiré/);
  const sent = acr("ask", "On garde le 1 ?", "--badis", "--image", img);
  assert.equal(sent.status, 1);
  assert.match(sent.stderr, /pas encore regardé/);
  // A made-up approval is refused; a « oui » of Jarvis to a question naming this look opens it.
  const sign = [
    "look",
    "sign",
    l.id,
    "--codes",
    form.codes,
    "--compared",
    form.compared,
    "--defects",
    "corps troué",
    "--reason",
    "ébauche",
  ];
  const all = [...sign, ...answers.flatMap((a) => ["--answer", a]), "--approved", "q-aaaaaa"];
  assert.match(acr(...all).stderr, /il faut un « oui » de Jarvis ou de Badis/);
  updateApprovals((list) => {
    list.push({
      id: "q-aaaaaa",
      question: `${l.id} : montrer ?`,
      status: "answered",
      by: "jarvis",
      answeredFrom: "jarvis",
      answer: "Oui",
      terminal: "t",
    } as Approval);
  });
  assert.equal(acr(...all).status, 0);
  assert.match(
    lookNote([JSON.parse(readFileSync(join(ACR, "looks", l.id, "look.json"), "utf8"))]),
    /« amateur », montré avec l'accord q-aaaaaa/,
  );
});

test("the accepted past case (q-ee6e8f): it goes once each point is answered, and Badis reads both", () => {
  const { l, img, form } = look(ACCEPTED);
  const why = ["voulu : c'est le géant du groupe", "faux : l'espace est celui de la légende"];
  for (const answers of [undefined, why.slice(1), ["ok", "ok"], [why[0], "corrigé : c'est fait maintenant"]])
    assert.throws(() => signLook(l.id, { ...form, answers }, NOW), /réponds à chaque point[\s\S]*1\. Image de groupe/);
  assert.throws(() => signLook(l.id, { ...form, answers: [why[0], "reste : à revoir plus tard"] }, NOW), /contredit une réponse/);
  signLook(l.id, { ...form, answers: why }, NOW);
  const sent = acr("ask", "Ces planches te vont ?", "--badis", "--image", img);
  assert.equal(sent.status, 0, sent.stderr);
  const detail = loadApprovals().find((a) => a.id === sent.stdout.trim())?.detail ?? "";
  assert.match(detail, /\*\*Relecteur neuf\*\* : niveau « correct »\.\n- Image de groupe : .* → voulu : c'est le géant du groupe\n- /);
});

test("asking again about the same files keeps the first answer; a changed file is asked about again", () => {
  const { l, img } = look(REFUSED);
  const kinder = () => parseEye(output({ niveau: "studio", bizarre: [] }));
  const again = makeLook([img], [], "essai", NOW);
  assert.equal(addEye(again, kinder).level, "amateur");
  ffmpeg("-f", "lavfi", "-i", "testsrc2=s=400x300", "-frames:v", "1", img);
  assert.equal(addEye(makeLook([img], [], "essai", NOW), kinder).level, "studio");
  assert.ok(l.eye);
});

test("nobody can answer: the author may still sign, and Badis reads that nobody else looked", () => {
  const { l, form } = look("no structured answer");
  assert.match(l.eye?.failed ?? "", /no usable answer/);
  assert.match(lookNote([signLook(l.id, form, NOW)]), /personne n'a pu relire, seul l'auteur a regardé/);
  const { l: skipped, form: f } = look(ACCEPTED);
  const file = join(ACR, "looks", skipped.id, "look.json");
  writeFileSync(file, JSON.stringify({ ...skipped, eye: undefined }));
  assert.throws(() => signLook(skipped.id, f, NOW), /le relecteur neuf n'est pas passé/);
});

test("neither an added file nor an older signature frees an « amateur » visual; leaving it out does", () => {
  const { l: early, img, form } = look("no structured answer");
  signLook(early.id, form, NOW); // nobody could answer that day
  addEye(makeLook([img], [], "essai", NOW), () => parseEye(output(REFUSED)));
  const late = acr("ask", "On garde ?", "--badis", "--image", img);
  assert.equal(late.status, 1);
  assert.match(late.stderr, /le relecteur neuf a jugé « amateur »[\s\S]*troué et déchiré/);
  const { l: other, img: good } = look(ACCEPTED);
  const both = makeLook([img, good], [], "essai", NOW);
  addEye(both, () => parseEye(output({ niveau: "studio", bizarre: [] })));
  assert.throws(() => signLook(both.id, form, NOW), /« amateur »/);
  assert.equal(condemned([sha256(good)], NOW), undefined);
  const { l: set, img: weak } = look(REFUSED);
  assert.equal(condemned([sha256(weak), sha256(good)], NOW)?.id, set.id);
  assert.ok(other.eye);
});

test("who may let an « amateur » visual through: not the author, not Jarvis for himself", () => {
  const q = (o: Partial<Approval>) =>
    [{ id: "q-1", question: "l-abcdef : montrer ?", status: "answered", by: "jarvis", answer: "Oui", ...o }] as Approval[];
  const ok = (o: Partial<Approval>) => lookApproved("l-abcdef", "q-1", q(o));
  assert.equal(ok({ answeredFrom: "jarvis" }), true);
  assert.equal(ok({}), false); // the agent typed « acr answer » itself
  assert.equal(ok({ answeredFrom: "jarvis", askedByJarvis: true }), false);
  assert.equal(ok({ askedByJarvis: true, by: "badis" }), true);
  assert.equal(ok({ answeredFrom: "jarvis", answer: "Non" }), false);
  assert.equal(ok({ answeredFrom: "jarvis", question: "autre chose ?" }), false);
  assert.equal(ok({ by: "badis", question: "autre chose ?" }), false);
});

test("acr records whether Jarvis's own terminal asked or answered", () => {
  writeFileSync(join(ACR, "roles.json"), JSON.stringify({ jarvis: "term_j" }));
  const as = (terminal: string, ...args: string[]) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
      encoding: "utf8",
      cwd: TMP,
      env: { ...process.env, ACR_HOME: ACR, ORCA_TERMINAL_HANDLE: terminal, ACR_ROLE: "" },
    });
  const seen = (asker: string, answerer: string) => {
    const id = as(asker, "ask", "l-abcdef : montrer quand même ?", "--options", "Oui|Non").stdout.trim();
    as(answerer, "answer", id, "Oui");
    const a = loadApprovals().find((x) => x.id === id);
    assert.equal(a?.status, "answered");
    return [a?.askedByJarvis, a?.answeredFrom];
  };
  assert.deepEqual(seen("term_a", "term_j"), [undefined, "jarvis"]);
  assert.deepEqual(seen("term_a", "term_a"), [undefined, undefined]);
  assert.deepEqual(seen("term_j", "term_j"), [true, "jarvis"]);
});

test("a cut-out is shown on white, a long page also in slices", () => {
  const size = (jpeg: string) => {
    const f = join(TMP, "size.jpg");
    writeFileSync(f, Buffer.from(jpeg, "base64"));
    const raw = execFileSync("ffmpeg", ["-v", "error", "-i", f, "-vf", "scale=1:1", "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
    const wh = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", f], { encoding: "utf8" });
    return { grey: raw[0], wh: wh.trim() };
  };
  const cut = join(TMP, "cut.png");
  ffmpeg("-f", "lavfi", "-i", "color=red@0.0:s=300x200,format=rgba", "-frames:v", "1", cut);
  const [only, ...none] = eyeImages([cut], TMP);
  assert.ok(size(only).grey > 250);
  assert.equal(none.length, 0);
  const page = join(TMP, "page.png");
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=1000x6000", "-frames:v", "1", page);
  assert.deepEqual(
    eyeImages([page], TMP).map((j) => size(j).wh),
    ["333,2000", "1000,2000", "1000,2000", "1000,2000"],
  );
});

test("claude gets the pictures alone, without tools or settings, and its answer is read", () => {
  const { img } = look(ACCEPTED);
  const clip = join(TMP, "clip.mp4");
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=3", "-pix_fmt", "yuv420p", clip);
  const images = eyeImages([img, clip], TMP);
  assert.equal(images.length, 3); // the picture, and two boards of the video
  for (const [rate, frames, boards] of [
    ["30", "1", 1],
    ["1/5", "3", 2],
  ] as const) {
    const odd = join(TMP, `odd-${frames}.mp4`);
    ffmpeg("-f", "lavfi", "-i", `testsrc=s=320x180:r=${rate}`, "-frames:v", frames, "-pix_fmt", "yuv420p", odd);
    assert.equal(eyeImages([odd], TMP).length, boards, frames);
  }
  const bin = join(TMP, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${TMP}/args'\ncat > '${TMP}/stdin'\ncat <<'E'\n${output(ACCEPTED)}E\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  let eye: Eye;
  try {
    const account = { id: "x", label: "x", configDir: join(TMP, "claude"), role: "worker", models: ["*"], projects: ["*"] };
    eye = freshEye(account as Parameters<typeof freshEye>[0], images, TMP);
  } finally {
    process.env.PATH = path;
  }
  assert.deepEqual(eye, { level: "correct", odd: ACCEPTED.bizarre });
  assert.match(readFileSync(join(TMP, "args"), "utf8"), /--safe-mode\n--no-session-persistence\n--tools\n\n/);
  const sent = JSON.parse(readFileSync(join(TMP, "stdin"), "utf8")).message.content;
  assert.deepEqual(
    sent.map((c: { type: string }) => c.type),
    ["image", "image", "image", "text"],
  );
  assert.doesNotMatch(sent[3].text, /clip|p\d+\.png/); // no name or context slips in
});
