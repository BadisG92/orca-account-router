import assert from "node:assert/strict";
import { test } from "node:test";
import { launchAllowed } from "../src/roles.ts";

test("workers may not launch", () => {
  assert.equal(launchAllowed({ ACR_ROLE: "worker" }, "/p/a").ok, false);
});

test("orchestrators stay in their project", () => {
  const env = { ACR_ROLE: "orchestrator", ACR_SCOPE: "/p/a" };
  assert.equal(launchAllowed(env, "/p/a").ok, true);
  assert.equal(launchAllowed(env, "/p/a/sub").ok, true);
  assert.equal(launchAllowed(env, "/p/ab").ok, false);
  assert.equal(launchAllowed(env, "/p/b").ok, false);
});

test("no role means no restriction", () => {
  assert.equal(launchAllowed({}, "/anywhere").ok, true);
});

import { desiredAccount } from "../src/orchestrator.ts";

test("orchestrator fails over when full and comes back after recovery", () => {
  assert.equal(desiredAccount("perso", "perso", { five: 50, seven: 10 }, "badis"), "perso");
  assert.equal(desiredAccount("perso", "perso", { five: 96, seven: 10 }, "badis"), "badis");
  assert.equal(desiredAccount("perso", "perso", { five: 96, seven: 10 }, undefined), "perso", "no worker: stay");
  assert.equal(desiredAccount("perso", "badis", { five: 85, seven: 10 }, "badis"), "badis", "hysteresis");
  assert.equal(desiredAccount("perso", "badis", { five: 10, seven: 10 }, "badis"), "perso", "back home");
  assert.equal(desiredAccount("perso", undefined, { five: 10, seven: 99 }, "contact"), "contact", "weekly full");
});
