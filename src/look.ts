// Nothing is shown to Badis before someone looked at it (`acr look`). He kept receiving pictures and
// videos with a defect one sees at once: a third arm, a sword gone in the middle of an attack, a
// character that is not the reference.
//
//   acr look <file>… --ref <image>… | --no-ref "<why>"     makes the control sheets to open
//   acr look sign <id> --codes "…" --compared "…" --defects "aucun" | "…" --reason "<why show it anyway>"
//                      --answer "voulu|faux|reste : <why>" (one per point of the fresh eye) --approved <q-id>
//
// `acr look` also shows the files to someone who knows nothing of the work (fresh-eye.ts): the author
// answers each point he raises, and a level « amateur » is only signed once another person said yes.
// A sheet shows the reference beside the picture, the picture's zones at real size, or a video frame
// by frame. Each sheet carries a random code that is only drawn in its pixels: signing takes every
// code, so every sheet was opened. `acr ask|tell` refuses a file whose exact content (sha256)
// has no signed look, and shows Badis what was compared and which defects are left.
// Not guaranteed: that whoever opened the sheets looked carefully, or told the truth about them. Nor
// does it stop an agent that forges look.json: it guards against haste, not against fraud.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomInt, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Eye } from "./fresh-eye.ts";
import { DATA, writeAtomic } from "./store.ts";
import { VIDEO_RE } from "./video.ts";

export const LOOKS = join(DATA, "looks");
/** A look goes this long after it was made; its file must then be looked at again. */
export const LOOK_TTL = 7 * 86400;
const MAX_TRIES = 3;
const NONE = /^(aucune?|rien|none)[\s.!]*$/i;
const ANSWER = /^(voulu|faux|reste)\s*:\s*\S.{9,}/i;
const SHEET = 1500; // px: about what a model sees of a picture without shrinking it
const MAX_ZONES = 6;
const MAX_FRAMES = 40;

export interface Look {
  id: string;
  at: number;
  files: { path: string; sha256: string }[];
  refs: string[];
  noRef?: string; // why there is nothing to compare with
  sheets: { path: string; shows: string; code: string }[]; // code: its slow hash
  eye?: Eye; // what someone without context said of these files
  tries: number;
  signed?: { at: number; by: string; compared: string; defects: string; reason?: string; answers?: string[]; approved?: string };
}

export const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
/** Slow on purpose (~50 ms): trying every code against look.json takes hours, opening the sheets takes seconds. */
const codeHash = (id: string, code: string) => scryptSync(code, id, 32, { N: 32768, maxmem: 64 * 1024 * 1024 }).toString("hex");
const lookFile = (id: string) => join(LOOKS, id, "look.json");

// 5 × 7 letters without look-alikes (no B/8, O/0, I/1, S/5, Z/2, G/6): this ffmpeg has no drawtext.
const GLYPHS: Record<string, string> = {
  A: "01110100011000111111100011000110001",
  C: "01110100011000010000100001000101110",
  E: "11111100001000011110100001000011111",
  F: "11111100001000011110100001000010000",
  H: "10001100011000111111100011000110001",
  K: "10001100101010011000101001001010001",
  L: "10000100001000010000100001000011111",
  N: "10001110011010110011100011000110001",
  P: "11110100011000111110100001000010000",
  T: "11111001000010000100001000010000100",
  X: "10001100010101000100010101000110001",
  Y: "10001100010101000100001000010000100",
  "3": "11110000010000101110000010000111110",
  "4": "00010001100101010010111110001000010",
  "7": "11111000010001000100010000100001000",
};
export const newCode = () => Array.from({ length: 5 }, () => Object.keys(GLYPHS)[randomInt(Object.keys(GLYPHS).length)]).join("");

/** The code drawn in black on white, as a PGM picture. */
export function drawCode(code: string, scale = 6): Buffer {
  const w = (code.length * 6 + 1) * scale;
  const h = 9 * scale;
  const px = Buffer.alloc(w * h, 255);
  [...code].forEach((c, i) => {
    [...GLYPHS[c]].forEach((bit, k) => {
      if (bit === "0") return;
      const x = (i * 6 + 1 + (k % 5)) * scale;
      const y = (1 + Math.floor(k / 5)) * scale;
      for (let r = 0; r < scale; r++) px.fill(0, (y + r) * w + x, (y + r) * w + x + scale);
    });
  });
  return Buffer.concat([Buffer.from(`P5 ${w} ${h} 255\n`), px]);
}

interface Sheet {
  inputs: string[][]; // ffmpeg input arguments, one list per input
  filter: string; // from [0:v]… to [body]
  shows: string;
}

/**
 * The zones of a picture, one per sheet: at real size when it is larger than a sheet and MAX_ZONES are
 * enough; two enlarged halves for a smaller one (a board of frames: its details are missed at real size).
 */
export function zones(w: number, h: number): { x: number; y: number; w: number; h: number }[] {
  if (Math.max(w, h) < 600) return [];
  let [cols, rows] = [Math.ceil(w / SHEET), Math.ceil(h / SHEET)];
  if (cols * rows === 1) [cols, rows] = w > h ? [2, 1] : [1, 2];
  while (cols * rows > MAX_ZONES) {
    if (cols > rows) cols--;
    else rows--;
  }
  const [zw, zh] = [Math.ceil(w / cols), Math.ceil(h / rows)];
  return Array.from({ length: cols * rows }, (_, i) => {
    const [x, y] = [(i % cols) * zw, Math.floor(i / cols) * zh];
    return { x, y, w: Math.min(zw, w - x), h: Math.min(zh, h - y) };
  });
}

/** How a video is cut into sheets of frames: at most MAX_FRAMES, at least 4 per second when they fit. */
export function framePlan(duration: number, portrait: boolean): { step: number; cols: number; rows: number; sheets: number } {
  const [cols, rows] = portrait ? [4, 2] : [2, 4];
  const step = Math.max(0.25, duration / MAX_FRAMES);
  return { step, cols, rows, sheets: Math.max(1, Math.ceil(duration / step / (cols * rows) - 1e-6)) };
}

/** Size as decoded (a phone photo is turned by its EXIF) and, for a video, the time of its last picture (the sound may last longer). */
function measure(path: string): { w: number; h: number; last: number } {
  const info = spawnSync("ffmpeg", ["-hide_banner", "-i", path, "-frames:v", "1", "-vf", "showinfo", "-f", "null", "-"], {
    encoding: "utf8",
    timeout: 20_000,
  });
  const m = info.stderr?.match(/ s:(\d+)x(\d+) /);
  if (!m) throw new Error(`not a picture or a video: ${path}`);
  let last = 0;
  if (VIDEO_RE.test(path)) {
    const args = ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", path];
    const times = execFileSync("ffprobe", args, { encoding: "utf8", timeout: 20_000, maxBuffer: 64 * 1024 * 1024 })
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number)
      .filter(Number.isFinite);
    const [first, end] = times.reduce(([a, b], t) => [Math.min(a, t), Math.max(b, t)], [Number.POSITIVE_INFINITY, 0]);
    last = Math.max(0, end - first);
  }
  return { w: Number(m[1]), h: Number(m[2]), last };
}

/** Start of the `span` seconds where the picture changes most: a blow, a fall, a cut. */
export function busiest(changes: { t: number; score: number }[], span: number): number {
  let best = { t: 0, sum: -1 };
  for (const { t } of changes) {
    const sum = changes.reduce((n, c) => n + (c.t >= t && c.t < t + span ? c.score : 0), 0);
    if (sum > best.sum) best = { t, sum };
  }
  return best.t;
}

function changesOf(path: string): { t: number; score: number }[] {
  const vf = "fps=15,scale=320:-2,select='gte(scene,0)',metadata=print:file=-";
  const out = execFileSync("ffmpeg", ["-v", "error", "-i", path, "-vf", vf, "-an", "-f", "null", "-"], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...out.matchAll(/pts_time:([\d.]+)\s+lavfi\.scene_score=([\d.]+)/g)].map((m) => ({ t: Number(m[1]), score: Number(m[2]) }));
}

const fit = (w: number, h: number) => `scale='min(${w},iw)':'min(${h},ih)':force_original_aspect_ratio=decrease,setsar=1,format=rgb24`;
/** An input on a white ground (a cut-out character is transparent), then fitted. */
const flat = (n: number, w: number, h: number, out: string) =>
  `[${n}:v]format=rgba,split[x${n}][y${n}];[x${n}]drawbox=color=white:t=fill:replace=1[g${n}];[g${n}][y${n}]overlay=format=auto,${fit(w, h)}[${out}]`;

function sheetsOf(path: string, refs: string[]): Sheet[] {
  const { w, h, last: duration } = measure(path);
  const name = basename(path);
  const video = VIDEO_RE.test(path);
  const last = Math.max(0, duration - 0.02); // the last picture: the end is where poses break
  const at = (t: number) => ["-ss", t.toFixed(2), "-i", path];
  // Two pictures in one sheet: side by side when they are tall, one above the other when wide.
  const [stack, cw, ch] = w > h ? ["vstack", SHEET, 720] : ["hstack", 745, SHEET];
  const pad = `pad=${cw}:${ch}:(ow-iw)/2:(oh-ih)/2:gray`;
  const out: Sheet[] = [];
  // The reference and the file in one picture: the comparison is made by looking, not from memory.
  for (const ref of refs)
    out.push({
      inputs: [["-i", ref], video ? at(last) : ["-i", path]],
      filter: `${flat(0, cw, ch, "a")};${flat(1, cw, ch, "b")};[a]${pad}[c];[b]${pad}[d];[c][d]${stack}[body]`,
      shows: `référence ${basename(ref)} ${w > h ? "en haut" : "à gauche"}, ${name} ${w > h ? "en bas" : "à droite"}`,
    });
  if (video) {
    const { step, cols, rows, sheets } = framePlan(duration, h > w);
    const each = step * cols * rows;
    for (let i = 0; i < sheets; i++)
      out.push({
        inputs: [["-ss", String(i * each), "-t", String(each), "-i", path]],
        filter: `[0:v]fps=1/${step},${fit(Math.floor(SHEET / cols), 760)},tile=${cols}x${rows}:padding=4:color=gray[body]`,
        shows: `${name}, images de ${(i * each).toFixed(1)} s à ${Math.min(duration, (i + 1) * each).toFixed(1)} s (une toutes les ${step.toFixed(2)} s)`,
      });
    // The busiest second again, eight frames of it: a fall lasts less than two frames of the sheets above.
    if (step > 0.13 && duration > 1) {
      const t = Math.min(busiest(changesOf(path), 1), duration - 1);
      out.push({
        inputs: [["-ss", t.toFixed(2), "-t", "1", "-i", path]],
        filter: `[0:v]fps=8,${fit(Math.floor(SHEET / cols), 760)},tile=${cols}x${rows}:padding=4:color=gray[body]`,
        shows: `${name}, le moment le plus animé, de ${t.toFixed(1)} s à ${(t + 1).toFixed(1)} s (une toutes les 0.13 s)`,
      });
    }
    // A few frames large: a hand or a face is too small on the sheets above.
    for (const [t1, t2] of [
      [last / 4, last / 2],
      [(last * 3) / 4, last],
    ])
      out.push({
        inputs: [at(t1), at(t2)],
        filter: `[0:v]${fit(cw, ch)},${pad}[a];[1:v]${fit(cw, ch)},${pad}[b];[a][b]${stack}[body]`,
        shows: `${name} en grand, à ${t1.toFixed(1)} s et ${t2.toFixed(1)} s`,
      });
    return out;
  }
  const parts = zones(w, h);
  if (!refs.length || !parts.length)
    out.push({ inputs: [["-i", path]], filter: flat(0, SHEET, SHEET, "body"), shows: `${name} en entier` });
  parts.forEach((z, i) => {
    out.push({
      inputs: [["-i", path]],
      filter: `${flat(0, w, h, "all")};[all]crop=${z.w}:${z.h}:${z.x}:${z.y},scale=${SHEET}:${SHEET}:force_original_aspect_ratio=decrease,setsar=1[body]`,
      shows: `${name}, zone ${i + 1} sur ${parts.length}${z.w > SHEET || z.h > SHEET ? " (réduite)" : ""}`,
    });
  });
  return out;
}

/** Make the sheets of these files. The codes are returned to no one: they are only in the pictures. */
export function makeLook(files: string[], refs: string[], noRef: string | undefined, now: number, code: () => string = newCode): Look {
  sweepLooks(now);
  const id = `l-${randomBytes(3).toString("hex")}`;
  const dir = join(LOOKS, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    // Hashed before the sheets are drawn: a file rendered again meanwhile no longer matches.
    const look: Look = { id, at: now, files: files.map((path) => ({ path, sha256: sha256(path) })), refs, noRef, sheets: [], tries: 0 };
    for (const s of files.flatMap((f) => sheetsOf(f, refs))) {
      const n = look.sheets.length + 1;
      const c = code();
      const strip = join(dir, "code.pgm");
      const path = join(dir, `${String(n).padStart(2, "0")}.jpg`);
      writeFileSync(strip, drawCode(c));
      const filter = `${s.filter};[body]format=rgb24,pad='max(iw,200)':ih+60:0:60:white[p];[p][${s.inputs.length}:v]overlay=4:3`;
      const args = ["-v", "error", "-y", ...s.inputs.flat(), "-i", strip, "-filter_complex", filter, "-frames:v", "1", "-q:v", "3", path];
      execFileSync("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });
      rmSync(strip);
      if (!existsSync(path)) throw new Error(`no sheet could be made: ${s.shows}`);
      look.sheets.push({ path, shows: s.shows, code: codeHash(id, c) });
    }
    saveLook(look);
    return look;
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

const includesAll = (shas: string[], l: Look) => l.files.every((f) => shas.includes(f.sha256));
const shasOf = (l: Look) => l.files.map((f) => f.sha256);

/** What the fresh eye sees, as JPEG in base64: each picture whole (a long page also in slices), each video as two boards of eight frames. */
export function eyeImages(paths: string[], dir: string): string[] {
  const out = join(dir, "eye.jpg");
  const draw = (input: string[], filter: string) => {
    const args = ["-v", "error", "-y", ...input, "-filter_complex", `${filter}`, "-map", "[body]", "-frames:v", "1", "-q:v", "2", out];
    execFileSync("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });
    const jpeg = readFileSync(out).toString("base64");
    rmSync(out);
    return jpeg;
  };
  return paths.flatMap((path) => {
    const { w, h, last } = measure(path);
    if (VIDEO_RE.test(path)) {
      const half = Math.max(last, 0.2) / 2;
      // One picture (or nearly) has no second half: ffmpeg would find nothing there.
      return (last > 0.2 ? [0, half] : [0]).map((from) =>
        draw(
          ["-ss", from.toFixed(2), ...(from ? [] : ["-t", half.toFixed(2)]), "-i", path],
          `[0:v]fps=${8 / half},scale='min(450,iw)':-2,tile=4x2:padding=4[body]`,
        ),
      );
    }
    const whole = draw(["-i", path], flat(0, 2000, 2000, "body"));
    const ratio = Math.max(w, h) / Math.min(w, h);
    const n = ratio > 2.5 ? Math.min(6, Math.ceil(ratio / 2)) : 0; // a phone screen (2.2) stays whole
    const slices = Array.from({ length: n }, (_, i) => {
      const crop = h > w ? `crop=iw:ih/${n}:0:${i}*ih/${n}` : `crop=iw/${n}:ih:${i}*iw/${n}:0`;
      return draw(["-i", path], `${flat(0, w, h, "all")};[all]${crop},scale=2000:2000:force_original_aspect_ratio=decrease[body]`);
    });
    return [whole, ...slices];
  });
}

/**
 * The look where a fresh eye called « amateur » some of these files (all of that look's files are
 * among them), when nobody approved it since: neither an added file nor an older signature frees them.
 * Leaving the weak file out of a set does.
 */
export function condemned(shas: string[], now: number): Look | undefined {
  if (!existsSync(LOOKS)) return undefined;
  const all = readdirSync(LOOKS)
    .map(readLook)
    .filter((l): l is Look => !!l && l.at > now - LOOK_TTL);
  return all.find(
    (l) => l.eye?.level === "amateur" && includesAll(shas, l) && !all.some((o) => o.signed?.approved && includesAll(shasOf(o), l)),
  );
}

/**
 * Show the files of a look to a fresh eye and keep what it says. The same files are not asked about
 * twice: its first answer stands, a kinder one is not drawn by asking again. When nobody can answer
 * (no quota left), the look can still be signed, and Badis reads that nobody else saw it.
 */
export function addEye(look: Look, ask: (images: string[]) => Eye): Eye {
  const before = readdirSync(LOOKS)
    .map(readLook)
    .find((l) => l && l.id !== look.id && l.eye?.level && includesAll(shasOf(look), l) && includesAll(shasOf(l), look));
  try {
    look.eye =
      before?.eye ??
      ask(
        eyeImages(
          look.files.map((f) => f.path),
          join(LOOKS, look.id),
        ),
      );
  } catch (e) {
    look.eye = { odd: [], failed: (e as Error).message.split("\n")[0].slice(0, 200) };
  }
  saveLook(look);
  return look.eye;
}

export function saveLook(look: Look): void {
  mkdirSync(join(LOOKS, look.id), { recursive: true, mode: 0o700 });
  writeAtomic(lookFile(look.id), JSON.stringify(look, null, 1));
}

function readLook(id: string): Look | undefined {
  try {
    return JSON.parse(readFileSync(lookFile(id), "utf8")) as Look;
  } catch {
    return undefined;
  }
}

/** Sign a look: every code read on its sheet, what was compared, the defects left. Throws what is missing. */
export function signLook(
  id: string,
  f: { codes: string; compared: string; defects: string; reason?: string; answers?: string[]; approved?: string; by: string },
  now: number,
): Look {
  const look = /^l-[0-9a-f]{6}$/.test(id) ? readLook(id) : undefined;
  if (!look) throw new Error(`contrôle inconnu : ${id}. Refais acr look <fichier>.`);
  if (look.tries >= MAX_TRIES) throw new Error(`${id} : trop d'essais faux. Refais acr look <fichier> et ouvre chaque planche.`);
  if (f.compared.trim().length < 15)
    throw new Error("--compared : dis ce que tu as regardé (visage, mains, arme, proportions, texte, bords, mouvement…)");
  if (!f.defects.trim()) throw new Error('--defects : écris les défauts qui restent, ou "aucun"');
  const reason = f.reason?.trim();
  // Said before the codes are read: it costs no try.
  if (!NONE.test(f.defects.trim()) && !reason)
    throw new Error(
      'il reste des défauts : corrige-les et refais acr look sur le nouveau fichier. S\'il faut quand même le montrer (ébauche, avis demandé), ajoute --reason "<pourquoi>" : Badis lira les deux.',
    );
  if (!look.eye) throw new Error(`${id} : le relecteur neuf n'est pas passé. Refais acr look <fichier>.`);
  const answers = (f.answers ?? []).map((a) => a.replace(/\s+/g, " ").trim());
  if (answers.length !== look.eye.odd.length || answers.some((a) => !ANSWER.test(a)))
    throw new Error(
      `réponds à chaque point du relecteur neuf, dans l'ordre, par --answer "voulu : <pourquoi>", "faux : <ce qu'on voit vraiment>" ou "reste : <pourquoi le montrer quand même>". Un vrai défaut se corrige avant (nouveau fichier, nouveau contrôle) :\n${eyePoints(look.eye)}`,
    );
  if (NONE.test(f.defects.trim()) && answers.some((a) => /^reste/i.test(a)))
    throw new Error("--defects « aucun » contredit une réponse « reste : … » : écris ce défaut");
  const weak = f.approved ? undefined : condemned(shasOf(look), now);
  if (weak?.eye)
    throw new Error(
      `le relecteur neuf juge ce visuel « amateur » : Badis ne le reçoit pas. Refais-le, ou change de méthode si c'est déjà la deuxième fois. ` +
        `Si tu es sûr qu'il se trompe, demande à quelqu'un d'autre : acr ask "${id} : montrer quand même ${look.files.map((x) => x.path).join(", ")} ? <pourquoi>" --options "Oui|Non" (sans joindre l'image), puis signe avec --approved <q-…>.\n${eyePoints(weak.eye)}`,
    );
  const given = f.codes
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  const missing = look.sheets.filter((s, i) => !given[i] || codeHash(id, given[i]) !== s.code);
  if (missing.length || given.length !== look.sheets.length) {
    look.tries++;
    saveLook(look);
    throw new Error(
      `${given.length} code(s) donné(s) pour ${look.sheets.length} planche(s), dans l'ordre des planches. À ouvrir : ${missing.map((s) => s.path).join(", ") || "aucune, un code en trop"}`,
    );
  }
  look.signed = {
    at: now,
    by: f.by,
    compared: f.compared.trim().slice(0, 400),
    defects: f.defects.trim().slice(0, 400),
    reason: reason?.slice(0, 200),
    answers: answers.map((a) => a.slice(0, 200)),
    approved: f.approved,
  };
  saveLook(look);
  return look;
}

/** The signed look of this exact content, the latest one, if any. */
export function signedLook(sha: string, now: number): Look | undefined {
  if (!existsSync(LOOKS)) return undefined;
  return readdirSync(LOOKS)
    .map(readLook)
    .filter((l): l is Look => !!l?.signed && l.at > now - LOOK_TTL && l.files.some((x) => x.sha256 === sha))
    .sort((a, b) => (b.signed?.at ?? 0) - (a.signed?.at ?? 0))[0];
}

/** The points of the fresh eye, numbered. */
export const eyePoints = (eye: Eye) => eye.odd.map((p, i) => `  ${i + 1}. ${p}`).join("\n");

/** What Badis reads of the fresh eye: each point, and what the author answers. */
function eyeNote(look: Look): string {
  const { eye, signed } = look;
  if (!eye) return "";
  if (eye.failed) return "\n**Relecteur neuf** : personne n'a pu relire, seul l'auteur a regardé.";
  const approved = signed?.approved ? `, montré avec l'accord ${signed.approved}` : "";
  const points = eye.odd.map((p, i) => `\n- ${p.slice(0, 200)} → ${signed?.answers?.[i] ?? ""}`).join("");
  return `\n**Relecteur neuf** : niveau « ${eye.level} »${approved}.${points}`;
}

/** What Badis reads under the pictures of a question. */
export function lookNote(looks: Look[]): string {
  return [...new Map(looks.map((l) => [l.id, l])).values()]
    .map((l) => {
      const ref = l.refs.length ? `comparé à ${l.refs.map((r) => basename(r)).join(", ")}` : `sans référence (${l.noRef})`;
      return `**Contrôle avant envoi** (${l.files.map((x) => basename(x.path)).join(", ")}) : ${ref} ; regardé : ${l.signed?.compared} ; défauts restants : ${l.signed?.defects}${l.signed?.reason ? ` (montré quand même : ${l.signed.reason})` : ""}.${eyeNote(l)}`;
    })
    .join("\n\n");
}

/** Why these files cannot be shown to Badis yet, in a message that says what to run. */
export function refusal(paths: string[]): string {
  return (
    `pas encore regardé : ${paths.map((p) => basename(p)).join(", ")}. Badis ne reçoit un visuel qu'après contrôle de ce fichier exact :\n` +
    `  1. acr look ${paths.map((p) => `"${p}"`).join(" ")} --ref "<image de référence validée>"   (ou --no-ref "<pourquoi il n'y en a pas>")\n` +
    "  2. ouvre chaque planche avec Read, corrige les défauts (un fichier modifié est à contrôler de nouveau)\n" +
    '  3. acr look sign <id> --codes "<code de chaque planche>" --compared "<ce que tu as vérifié>" --defects "aucun" --answer "<réponse à chaque point du relecteur neuf>"\n' +
    "Puis relance la même commande."
  );
}

/** Looks older than LOOK_TTL go, sheets included. */
export function sweepLooks(now: number): void {
  if (!existsSync(LOOKS)) return;
  for (const d of readdirSync(LOOKS)) {
    if (!/^l-[0-9a-f]{6}$/.test(d)) continue;
    const at = readLook(d)?.at ?? statSync(join(LOOKS, d)).mtimeMs / 1000;
    if (at < now - LOOK_TTL) rmSync(join(LOOKS, d), { recursive: true, force: true });
  }
}
