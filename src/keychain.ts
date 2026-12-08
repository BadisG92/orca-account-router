// Le Hub secrets in the macOS login keychain (generic passwords, account = the macOS user):
//   acr-hub-token     bearer token the iPhone sends
//   acr-hub-apns-key  APNs .p8 private key (base64, one line)
// Writing goes through `security -i` on stdin, so a secret never appears in a process's
// arguments (visible to `ps`). Values are restricted to base64/base64url characters, which
// need no quoting in that command language.

import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";

export const TOKEN_SERVICE = "acr-hub-token";
export const APNS_SERVICE = "acr-hub-apns-key";

const SECURITY = "/usr/bin/security";
const account = (): string => {
  const u = userInfo().username;
  if (!/^[A-Za-z0-9._-]+$/.test(u)) throw new Error("keychain: unexpected user name");
  return u;
};

export function keychainGet(service: string): string | undefined {
  try {
    return execFileSync(SECURITY, ["find-generic-password", "-a", account(), "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

/** Does the item exist? (no -w: the secret is not read) */
export function keychainHas(service: string): boolean {
  try {
    execFileSync(SECURITY, ["find-generic-password", "-a", account(), "-s", service], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function keychainSet(service: string, value: string): void {
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) throw new Error("keychain: refusing a value outside the base64 alphabet");
  if (!/^[a-z0-9-]+$/.test(service)) throw new Error("keychain: bad service name");
  execFileSync(SECURITY, ["-i"], {
    input: `add-generic-password -U -a "${account()}" -s ${service} -w ${value}\n`,
    stdio: ["pipe", "ignore", "ignore"],
  });
  if (!keychainHas(service)) throw new Error(`keychain: could not store ${service}`);
}
