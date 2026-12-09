import { prisma } from "@/lib/prisma";
import { repoKey } from "@/lib/job-order";

/** What the claim reads of a job to know which restic repositories it uses. */
export interface JobRepoRow {
  agentId: string;
  type: string;
  payload: unknown;
  snapshotId: string | null;
  restoreId: string | null;
}

const str = (payload: unknown, key: string): string | null => {
  const v = (payload as Record<string, unknown> | null)?.[key];
  return typeof v === "string" && v ? v : null;
};

/**
 * The repositories each job reads or writes, in the order given: a backup's
 * or drill's through its snapshot, a mirror's source snapshot and target, a
 * restore's snapshot. Resolved from the database - the payload kept in clear
 * doesn't carry a backup's destination.
 */
export async function reposOf(rows: JobRepoRow[]): Promise<string[][]> {
  const restoreIds = rows.filter((r) => r.type === "restore" && r.restoreId).map((r) => r.restoreId!);
  const restores = restoreIds.length
    ? await prisma.restoreJob.findMany({ where: { id: { in: restoreIds } }, select: { id: true, snapshotId: true } })
    : [];
  const restoreSnap = new Map(restores.map((r) => [r.id, r.snapshotId]));

  const snapOf = (r: JobRepoRow): string | null => {
    if (r.type === "mirror") return str(r.payload, "sourceSnapshotId");
    if (r.type === "restore") return r.restoreId ? (restoreSnap.get(r.restoreId) ?? null) : null;
    return r.snapshotId;
  };
  const snapIds = [...new Set(rows.map(snapOf).filter((s): s is string => !!s))];
  const snaps = snapIds.length
    ? await prisma.snapshot.findMany({
        where: { id: { in: snapIds } },
        select: { id: true, destinationId: true, agentId: true, destination: { select: { type: true } } },
      })
    : [];
  const snapRepo = new Map(snaps.map((s) => [s.id, repoKey(s.destinationId, s.destination.type === "local", s.agentId)]));

  const targetIds = [...new Set(rows.filter((r) => r.type === "mirror").map((r) => str(r.payload, "targetDestinationId")).filter((d): d is string => !!d))];
  const targets = targetIds.length
    ? await prisma.destination.findMany({ where: { id: { in: targetIds } }, select: { id: true, type: true } })
    : [];
  const targetLocal = new Map(targets.map((d) => [d.id, d.type === "local"]));

  return rows.map((r) => {
    const out: string[] = [];
    const snap = snapOf(r);
    const source = snap ? snapRepo.get(snap) : undefined;
    if (source) out.push(source);
    const target = r.type === "mirror" ? str(r.payload, "targetDestinationId") : null;
    // A mirror writes a "local" target on its own agent's host.
    if (target && targetLocal.has(target)) out.push(repoKey(target, targetLocal.get(target)!, r.agentId));
    return out;
  });
}
