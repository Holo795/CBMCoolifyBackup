import { NextResponse } from "next/server";
import { fullJobPayload } from "@/lib/jobs";
import { prisma } from "@/lib/prisma";
import { authenticateAgentFromRequest } from "@/lib/agent-auth";
import { checkedRepo, nextJob } from "@/lib/job-order";
import { reposOf } from "@/lib/job-repos";

/**
 * Long-poll: hand the next queued job to this agent, or 204 when idle.
 * The claim is atomic (queued → running only if still queued), so a job can
 * never be handed out twice. Which job goes first: see lib/job-order.
 */
export async function GET(req: Request) {
  const agent = await authenticateAgentFromRequest(req);
  if (!agent) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  await prisma.agent.update({
    where: { id: agent.id },
    data: { status: "online", lastSeenAt: new Date() },
  });

  for (let attempt = 0; attempt < 3; attempt++) {
    const [queued, active] = await Promise.all([
      prisma.agentJob.findMany({
        where: { agentId: agent.id, status: "queued" },
        orderBy: { createdAt: "asc" },
        select: { id: true, type: true, payload: true, agentId: true, snapshotId: true, restoreId: true, createdAt: true },
      }),
      // Running anywhere (on any agent): prunes and integrity checks (a prune
      // of their destination would only wait for the lock), and the jobs
      // that use a repository an integrity check would have to wait for.
      prisma.agentJob.findMany({
        where: { status: "running", type: { in: ["prune", "verify-destination", "backup", "mirror", "restore-drill", "restore"] } },
        select: { type: true, payload: true, agentId: true, snapshotId: true, restoreId: true },
      }),
    ]);
    const pruning = active.filter((j) => j.type === "prune" || (j.type === "verify-destination" && (j.payload as { deep?: unknown } | null)?.deep === true));
    const busy = new Set(pruning.map((j) => destinationOf(j.payload)).filter((d): d is string => !!d));
    const checking = new Set(active.map(checkedRepo).filter((r): r is string => !!r));
    const deepCheckQueued = queued.some((j) => checkedRepo(j));
    // Backups queued on any agent count only for a check waiting here.
    const backupsQueued = deepCheckQueued
      ? await prisma.agentJob.findMany({
          where: { status: "queued", type: "backup" },
          select: { type: true, payload: true, agentId: true, snapshotId: true, restoreId: true },
        })
      : [];
    const users = [...active.filter((j) => j.type !== "prune" && j.type !== "verify-destination"), ...backupsQueued];
    const [queuedRepos, inUse] = await Promise.all([
      checking.size ? reposOf(queued) : Promise.resolve(queued.map(() => [] as string[])),
      deepCheckQueued ? reposOf(users).then((r) => new Set(r.flat())) : Promise.resolve(new Set<string>()),
    ]);
    const job = nextJob(
      queued.map((j, i) => ({
        id: j.id,
        type: j.type,
        destinationId: destinationOf(j.payload),
        repos: queuedRepos[i],
        checks: checkedRepo(j),
        createdAt: j.createdAt,
      })),
      busy,
      { checking, inUse },
    );
    if (!job) break;
    const claimed = await prisma.agentJob.updateMany({
      where: { id: job.id, status: "queued" },
      data: { status: "running", claimedAt: new Date() },
    });
    if (claimed.count === 1) {
      // Read once taken: a prune may have had snapshots added to it until then.
      const taken = await prisma.agentJob.findUnique({ where: { id: job.id }, select: { payload: true, payloadEnc: true } });
      return NextResponse.json({ job: taken ? fullJobPayload(taken) : null });
    }
    // Someone else changed it in between (expired, cancelled): try the next one.
  }
  return new NextResponse(null, { status: 204 });
}

function destinationOf(payload: unknown): string | null {
  const id = (payload as { destinationId?: unknown } | null)?.destinationId;
  return typeof id === "string" ? id : null;
}
