import { test } from "node:test";
import assert from "node:assert/strict";
import { CHECK_MAX_YIELD_MS, checkedRepo, nextJob, repoKey } from "../src/lib/job-order";

const job = (id: string, type: string, destinationId: string | null = null) => ({ id, type, destinationId });

test("next job: restores, then backups, then drills, prunes last - oldest first within each", () => {
  const queued = [job("p1", "prune", "d1"), job("d1", "restore-drill"), job("b1", "backup"), job("b2", "backup"), job("r1", "restore")];
  assert.equal(nextJob(queued, new Set())?.id, "r1");
  assert.equal(nextJob(queued.filter((j) => j.id !== "r1"), new Set())?.id, "b1");
  assert.equal(nextJob([job("p1", "prune", "d1"), job("d1", "restore-drill")], new Set())?.id, "d1");
  assert.equal(nextJob([job("p1", "prune", "d1"), job("p2", "prune", "d2")], new Set())?.id, "p1");
  assert.equal(nextJob([], new Set()), null);
});

test("next job: no second prune on a destination already being pruned", () => {
  const queued = [job("p1", "prune", "d1"), job("p2", "prune", "d2")];
  assert.equal(nextJob(queued, new Set(["d1"]))?.id, "p2");
  assert.equal(nextJob(queued, new Set(["d1", "d2"])), null);
  // Without a destination (older payloads): not held back.
  assert.equal(nextJob([job("p0", "prune")], new Set(["d1"]))?.id, "p0");
});

const HOUR = 3600_000;
const now = new Date("2026-12-09T03:30:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const repoJob = (id: string, type: string, repos: string[], extra: { checks?: string; createdAt?: Date } = {}) => ({
  id,
  type,
  destinationId: null,
  repos,
  createdAt: extra.createdAt ?? ago(60_000),
  checks: extra.checks ?? null,
});

test("next job: backups, mirrors and drills wait while their repository is being checked", () => {
  const checking = { checking: new Set(["d1"]), inUse: new Set<string>() };
  const queued = [repoJob("b1", "backup", ["d1"]), repoJob("m1", "mirror", ["d2", "d1"]), repoJob("t1", "restore-drill", ["d1"])];
  assert.equal(nextJob(queued, new Set(), checking, now), null);
  // Another repository: not held.
  assert.equal(nextJob([...queued, repoJob("b2", "backup", ["d2"])], new Set(), checking, now)?.id, "b2");
  // A restore isn't held (someone is waiting on it): it waits for the lock.
  assert.equal(nextJob([...queued, repoJob("r1", "restore", ["d1"])], new Set(), checking, now)?.id, "r1");
  // Once the check is over, the backup goes.
  assert.equal(nextJob(queued, new Set(), { checking: new Set(), inUse: new Set() }, now)?.id, "b1");
});

test("next job: a local destination's check only holds the backups of the host it checks", () => {
  const local = repoKey("dl", true, "agentA");
  assert.equal(local, "dl@agentA");
  assert.equal(checkedRepo({ type: "verify-destination", payload: { deep: true, engine: "restic", destinationId: "dl", usageScope: "agentA" } }), local);
  const checking = { checking: new Set([local]), inUse: new Set<string>() };
  assert.equal(nextJob([repoJob("bA", "backup", [repoKey("dl", true, "agentA")])], new Set(), checking, now), null);
  assert.equal(nextJob([repoJob("bB", "backup", [repoKey("dl", true, "agentB")])], new Set(), checking, now)?.id, "bB");
});

test("next job: a deep check lets the repository's backups go first, for 2 hours at most", () => {
  const busy = { checking: new Set<string>(), inUse: new Set(["d1"]) };
  const check = (createdAt: Date) => repoJob("c1", "verify-destination", [], { checks: "d1", createdAt });
  assert.equal(nextJob([check(ago(10 * 60_000))], new Set(), busy, now), null);
  assert.equal(nextJob([check(ago(10 * 60_000))], new Set(), { checking: new Set(), inUse: new Set(["d2"]) }, now)?.id, "c1");
  // Never starved: after CHECK_MAX_YIELD_MS it goes anyway.
  assert.equal(nextJob([check(ago(CHECK_MAX_YIELD_MS))], new Set(), busy, now)?.id, "c1");
  assert.equal(CHECK_MAX_YIELD_MS, 2 * HOUR);
});

test("checkedRepo: only a deep check of a restic destination locks it", () => {
  const p = { deep: true, engine: "restic", destinationId: "d1", usageScope: "" };
  assert.equal(checkedRepo({ type: "verify-destination", payload: p }), "d1");
  assert.equal(checkedRepo({ type: "verify-destination", payload: { ...p, deep: false } }), null);
  assert.equal(checkedRepo({ type: "verify-destination", payload: { ...p, engine: "tar" } }), null);
  assert.equal(checkedRepo({ type: "backup", payload: p }), null);
  assert.equal(checkedRepo({ type: "verify-destination", payload: { scrubbed: true } }), null);
});
