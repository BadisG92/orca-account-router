// Who may start agents. Set by acr in the environment of what it launches:
//   ACR_ROLE=worker        a delegated agent: it may not launch more agents (no cascades)
//   ACR_ROLE=orchestrator  a project orchestrator: it may launch agents only inside ACR_SCOPE
//   (unset)                Badis, the general Jarvis session, scripts: no restriction
// This prevents accidents, not a determined agent: anything running as Badis can unset a variable.

export function launchAllowed(env: Record<string, string | undefined>, project: string): { ok: true } | { ok: false; reason: string } {
  if (env.ACR_ROLE === "worker") {
    return { ok: false, reason: "delegated agents may not launch other agents; ask your orchestrator" };
  }
  const scope = env.ACR_SCOPE;
  if (env.ACR_ROLE === "orchestrator" && scope && project !== scope && !project.startsWith(`${scope}/`)) {
    return { ok: false, reason: `this orchestrator may only delegate inside ${scope}` };
  }
  return { ok: true };
}
