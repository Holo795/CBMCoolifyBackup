/**
 * Which queued job an agent takes next. Oldest first within a rank, and:
 *  - a restore before anything (someone is waiting on it), then backups and
 *    agent updates, then drills, mirrors and checks, prunes last: a prune can
 *    wait days, a backup only its schedule's slot;
 *  - a prune only while no other prune and no integrity check runs on its
 *    destination (on any agent): it needs the repository to itself, so it
 *    would only wait for the lock - holding a slot a backup could use;
 *  - restic's `check` locks its repository exclusively for as long as it
 *    reads: no backup, mirror or drill of that repository starts meanwhile
 *    (each would wait for the lock - 30 min, then fail), and the check itself
 *    waits until the repository's backups are done, queued ones included -
 *    for CHECK_MAX_YIELD_MS at most, then it goes first.
 */
const RANK: Record<string, number> = {
  restore: 0,
  backup: 1,
  "update-agent": 1,
  "restore-drill": 2,
  mirror: 2,
  "verify-destination": 2,
  prune: 3,
};
const DEFAULT_RANK = 2;

/** Jobs held back while their repository is being checked. Not a restore:
 * someone is waiting on it - it waits for the lock instead. */
const HELD_DURING_CHECK = new Set(["backup", "mirror", "restore-drill"]);

/** How long a deep check lets a repository's backups go first. */
export const CHECK_MAX_YIELD_MS = 2 * 3600_000;

/**
 * A restic repository: the destination's one or, for a "local" destination,
 * the one on the host of the agent that writes it.
 */
export function repoKey(destinationId: string, local: boolean, agentId: string | null): string {
  return local ? `${destinationId}@${agentId ?? ""}` : destinationId;
}

/**
 * A deep restic check's repository (repoKey), or null for any other job.
 * Its payload carries usageScope: the agent whose repository it is for a
 * "local" destination, "" otherwise.
 */
export function checkedRepo(row: { type: string; payload: unknown }): string | null {
  const p = row.payload as Record<string, unknown> | null;
  if (row.type !== "verify-destination" || p?.deep !== true || p?.engine !== "restic") return null;
  const dest = strOf(p, "destinationId");
  if (!dest) return null;
  const scope = strOf(p, "usageScope");
  return repoKey(dest, !!scope, scope);
}

function strOf(payload: Record<string, unknown> | null, key: string): string | null {
  const v = payload?.[key];
  return typeof v === "string" && v ? v : null;
}

export interface QueuedJob {
  id: string;
  type: string;
  /** The destination a prune deletes from. */
  destinationId: string | null;
  /** Repositories (repoKey) the job reads or writes. */
  repos?: string[];
  /** A deep restic check: the repository it locks. */
  checks?: string | null;
  createdAt?: Date;
}

export interface RepoState {
  /** Repositories a deep check is running on. */
  checking: Set<string>;
  /** Repositories with a backup queued or running, or another job running. */
  inUse: Set<string>;
}

/** `queued` oldest first; `pruning`: destinations a prune or an integrity check is running on. */
export function nextJob<T extends QueuedJob>(
  queued: T[],
  pruning: Set<string>,
  repos: RepoState = { checking: new Set(), inUse: new Set() },
  now = new Date(),
): T | null {
  let best: T | null = null;
  let bestRank = Infinity;
  for (const j of queued) {
    if (j.type === "prune" && j.destinationId && pruning.has(j.destinationId)) continue;
    if (HELD_DURING_CHECK.has(j.type) && j.repos?.some((r) => repos.checking.has(r))) continue;
    if (j.checks && repos.inUse.has(j.checks) && !(j.createdAt && now.getTime() - j.createdAt.getTime() >= CHECK_MAX_YIELD_MS)) continue;
    const rank = RANK[j.type] ?? DEFAULT_RANK;
    if (rank < bestRank) {
      best = j;
      bestRank = rank;
    }
  }
  return best;
}
