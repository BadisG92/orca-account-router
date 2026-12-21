// Frozen copies of the pictures and videos of `acr ask` / `acr tell`. An agent often deletes its
// temporary folder, or renders the file again, before Badis opens the question: the phone must
// still show what was asked about. Each file is cloned when the question is recorded (APFS clone:
// no disk space until the original changes) into a folder of its own, under its own name:
//
//   ~/.acr/question-media/<16 hex>/<name>
//
// The approval keeps the original paths in `images` / `videos` (names, gallery ids, secret filter)
// and `copies` says where each one's copy is. Le Hub serves the copy.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Approval, INFO_UNREAD_TTL, loadApprovals, updateApprovals } from "./approvals.ts";
import { DATA } from "./store.ts";

export const QUESTION_MEDIA = join(DATA, "question-media");
/** A copy goes this long after its question was closed. */
export const COPY_TTL = 30 * 86400;

/** Clone a file; a plain copy when that fails (Node's own COPYFILE_FICLONE does not clone on macOS). */
function cloneFile(from: string, to: string): void {
  try {
    execFileSync("/bin/cp", ["-c", from, to], { stdio: "ignore", timeout: 20_000 });
  } catch {
    copyFileSync(from, to);
  }
}

/** Copy each file; one that cannot be copied is reported and the question goes with its original. */
export function freezeMedia(
  paths: string[],
  root = QUESTION_MEDIA,
  copy: (from: string, to: string) => void = cloneFile,
): { copies: Record<string, string>; failed: { path: string; error: string }[] } {
  const copies: Record<string, string> = {};
  const failed: { path: string; error: string }[] = [];
  for (const path of new Set(paths)) {
    const to = join(root, randomBytes(8).toString("hex"), basename(path));
    try {
      if (!statSync(path).isFile()) throw new Error("not a file");
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      copy(path, to);
      chmodSync(to, 0o600);
      copies[path] = to;
    } catch (e) {
      failed.push({ path, error: (e as Error).message });
      removeCopy(to, root);
    }
  }
  return { copies, failed };
}

/** Is this one of our copies: <root>/<16 hex>/<name>, in a real folder (not a link elsewhere)? */
function isCopy(path: string, root: string): boolean {
  const dir = dirname(path);
  if (resolve(path) !== path || dirname(dir) !== root || !/^[0-9a-f]{16}$/.test(basename(dir))) return false;
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return true; // already gone
  }
}

/** Remove one copy and its folder; false when it is not ours or could not be removed. */
function removeCopy(path: string, root: string): boolean {
  if (!isCopy(path, root)) return false;
  try {
    unlinkSync(path);
  } catch (e) {
    if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return false;
  }
  try {
    rmdirSync(dirname(path)); // only when empty
  } catch {
    // never made, or something else is in it
  }
  return true;
}

/** The question was not recorded after all: its copies go. */
export function discardCopies(copies: Record<string, string>, root = QUESTION_MEDIA): void {
  for (const p of Object.values(copies)) removeCopy(p, root);
}

/** The file to open for a question's picture or video: its copy, else the original. */
export function openPath(a: Pick<Approval, "copies">, path: string): string {
  const copy = a.copies?.[path];
  return copy && existsSync(copy) ? copy : path;
}

/** When a question was closed; an information never read leaves the phone after INFO_UNREAD_TTL. */
function closedAt(a: Approval): number | undefined {
  if (a.status === "answered" || a.status === "withdrawn") return a.answeredAt;
  if (a.status === "read") return a.readAt;
  if (a.status === "unread") return a.at + INFO_UNREAD_TTL;
  return undefined; // pending
}

/** Remove the copies of questions closed for COPY_TTL (`acr tick`); returns how many went. */
export function sweepCopies(now: number): number {
  const due = (list: Approval[]) =>
    list.filter((a) => a.copies && (closedAt(a) ?? now) < now - COPY_TTL && Object.values(a.copies).some((p) => isCopy(p, QUESTION_MEDIA)));
  if (!due(loadApprovals()).length) return 0; // almost always: no lock, no write
  return updateApprovals((list) => {
    let removed = 0;
    for (const a of due(list)) {
      const left = Object.entries(a.copies ?? {}).filter(([, p]) => !removeCopy(p, QUESTION_MEDIA));
      removed += Object.keys(a.copies ?? {}).length - left.length;
      a.copies = left.length ? Object.fromEntries(left) : undefined;
    }
    return removed;
  });
}

export interface BrokenMedia {
  id: string;
  project: string;
  path: string; // the original
  why: string;
}

/** Media of pending questions that the phone can no longer open. */
export function brokenMedia(list: Approval[]): BrokenMedia[] {
  const out: BrokenMedia[] = [];
  for (const a of list) {
    if (a.status !== "pending") continue;
    const media: { path: string; size?: number }[] = [...(a.images ?? []).map((path) => ({ path })), ...(a.videos ?? [])];
    for (const { path, size } of media) {
      const why = whyBroken(openPath(a, path), size);
      if (why) out.push({ id: a.id, project: a.project, path, why });
    }
  }
  return out;
}

function whyBroken(file: string, size: number | undefined): string | undefined {
  try {
    const st = statSync(file);
    if (!st.isFile() || !st.size) return "empty or not a file";
    if (size !== undefined && st.size !== size) return "rewritten since";
    accessSync(file, constants.R_OK);
    return undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "deleted" : "unreadable";
  }
}
