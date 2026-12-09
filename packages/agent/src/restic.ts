import { readdir, mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { knownHostsLine, normalizePrivateKey, parseKnownHosts, type ResolvedDestination } from "@cbm/shared";
import { recordHostKey } from "./hostkeys.js";
import { runCapture, type RunResult } from "./proc.js";
import { getSettings } from "./settings.js";

/**
 * restic's cache (the repository's index and trees), in the agent's work dir:
 * the work dir is a persistent volume, so the cache survives agent updates and
 * restic doesn't download the index again on every run (costly over SFTP).
 */
export function resticCacheDir(): string {
  return process.env.RESTIC_CACHE_DIR || join(agentWorkDir(), "restic-cache");
}

/** The agent's work dir (a persistent volume in the normal install). */
export function agentWorkDir(): string {
  return process.env.AGENT_WORK_DIR || "/tmp/cbm-agent";
}

let RESTIC = "restic";
export function setResticBin(bin: string) {
  RESTIC = bin;
}

export type ResticRun = RunResult;

/**
 * Everything needed to run restic against one destination: the repo URL + auth
 * env, any global `-o` args (the SFTP backend command for ssh destinations), and
 * a cleanup that removes the temp key/password files. Build once per job, run
 * all restic commands with it, then `cleanup()`.
 */
export interface ResticCtx {
  env: NodeJS.ProcessEnv;
  args: string[];
  cleanup: () => Promise<void>;
  /** Host paths restic reads besides the volume (a local repository, the ssh
   * connect script and keys) - mounted into a helper container when the agent
   * doesn't run in one itself (see restic-helper.ts). */
  paths: string[];
  /** Called when a command waits for another one's lock on the repository. */
  onLockWait?: () => void;
  /** An SFTP repository: where it is and the script that connects to it. */
  sftp?: { user: string; host: string; port: number; path: string; connect: string };
}

/** Logged when a restic command waits for the repository (the controller shows it as a state). */
export const LOCK_WAIT_MESSAGE = "Waiting for the repository lock: another job is using this destination";

/** restic's line when --retry-lock starts waiting ("repo already locked, waiting up to 30m0s for the lock",
 * written to stdout - unless --quiet), or its error once the wait is over (stderr). */
const LOCK_WAIT_LINE = /repo already locked, waiting|repository is already locked/;

/** A stderr listener that reports the first lock wait of one command. */
export function lockWatcher(ctx: ResticCtx): ((chunk: string) => void) | undefined {
  if (!ctx.onLockWait) return undefined;
  let told = false;
  return (chunk) => {
    if (told || !LOCK_WAIT_LINE.test(chunk)) return;
    told = true;
    ctx.onLockWait?.();
  };
}

/** Environment variables a restic context sets (forwarded to helper containers). */
export const RESTIC_ENV_KEYS = [
  "RESTIC_PASSWORD",
  "RESTIC_REPOSITORY",
  "RESTIC_CACHE_DIR",
  "RESTIC_READ_CONCURRENCY",
  "RESTIC_PACK_SIZE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_DEFAULT_REGION",
] as const;

/** Single-quote a token for POSIX sh (used when writing the connect script). */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// accept-new: a host key already in the file (the one the controller knows)
// must match - a changed one is refused; a host with none known is accepted and
// its key read back from the file afterwards (see hostkeys.ts). Unhashed, so
// the file says which host each key is for.
const SSH_OPTS = (knownHosts: string) => [
  "-o",
  "StrictHostKeyChecking=accept-new",
  "-o",
  `UserKnownHostsFile=${knownHosts}`,
  "-o",
  "GlobalKnownHostsFile=/dev/null",
  "-o",
  "HashKnownHosts=no",
  "-o",
  "ConnectTimeout=20",
  // Only the destination's own key or password: never the keys of an ssh-agent
  // or ~/.ssh on the agent's host, which a server counts as failed attempts
  // ("Too many authentication failures") before the password is even tried.
  "-o",
  "IdentityAgent=none",
  "-o",
  "IdentitiesOnly=yes",
  // Without it, ssh's "Permanently added '<host>' to the list of known hosts"
  // (printed on every connection: the known_hosts file is fresh each time)
  // ended up in job errors and alerts. Errors are still printed.
  "-o",
  "LogLevel=ERROR",
];

/** restic's S3 endpoint: keep the endpoint's scheme (an http:// MinIO/SeaweedFS
 * must not be dialled over TLS - restic then retries for ~15 min), https when
 * none is given, AWS when there is no endpoint. */
export function resticS3Endpoint(endpoint?: string): string {
  if (!endpoint) return "s3.amazonaws.com";
  const ep = endpoint.replace(/\/$/, "");
  return /^https?:\/\//.test(ep) ? ep : `https://${ep}`;
}

/**
 * `tmpBase`: where the ssh connect script and keys go - the agent's work dir
 * when a helper container runs restic, so the helper sees them (it shares the
 * agent's volumes, not its /tmp).
 */
export async function resticContext(dest: ResolvedDestination, password: string, tmpBase = tmpdir()): Promise<ResticCtx> {
  const { resticReadConcurrency, resticPackSize } = getSettings();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RESTIC_PASSWORD: password,
    RESTIC_CACHE_DIR: resticCacheDir(),
    // restic reads these itself; set from the agent's settings (env > CBM > default).
    RESTIC_READ_CONCURRENCY: String(resticReadConcurrency),
    RESTIC_PACK_SIZE: String(resticPackSize),
  };

  if (dest.type === "local") {
    env.RESTIC_REPOSITORY = `${dest.basePath.replace(/\/$/, "")}/restic-repo`;
    return { env, args: [], cleanup: async () => {}, paths: [dest.basePath] };
  }

  if (dest.type === "s3") {
    const prefix = dest.prefix ? `${dest.prefix.replace(/^\/|\/$/g, "")}/` : "";
    env.RESTIC_REPOSITORY = `s3:${resticS3Endpoint(dest.endpoint)}/${dest.bucket}/${prefix}restic-repo`;
    env.AWS_ACCESS_KEY_ID = dest.accessKeyId;
    env.AWS_SECRET_ACCESS_KEY = dest.secretAccessKey;
    env.AWS_DEFAULT_REGION = dest.region || "us-east-1";
    return { env, args: [], cleanup: async () => {}, paths: [] };
  }

  // ssh / sftp: restic's sftp backend shells out to ssh. We build a full ssh
  // command (key via -i, password via sshpass -f, bastion via a nested
  // ProxyCommand) and hand it to restic as `-o sftp.command=…`.
  const tmp = await mkdtemp(join(tmpBase, "cbm-restic-"));
  const secretFile = async (name: string, content: string, withNewline: boolean) => {
    const p = join(tmp, name);
    await writeFile(p, withNewline && !content.endsWith("\n") ? `${content}\n` : content, { mode: 0o600 });
    return p;
  };
  const known = [
    ...(dest.hostKey ? [knownHostsLine(dest.host, dest.port, dest.hostKey)] : []),
    ...(dest.jumpHost && dest.jumpHostKey ? [knownHostsLine(dest.jumpHost, dest.jumpPort, dest.jumpHostKey)] : []),
  ];
  const knownHosts = await secretFile("known_hosts", known.length ? `${known.join("\n")}\n` : "", false);

  // Build the auth prefix (sshpass) + key option for one hop.
  const hop = async (tag: string, key?: string, pwd?: string): Promise<{ prefix: string[]; keyOpt: string[] }> => {
    const prefix: string[] = [];
    const keyOpt: string[] = [];
    // CRLF line ends (a key pasted in a form) make `ssh -i` fail with "error in libcrypto".
    if (key) keyOpt.push("-i", await secretFile(`key_${tag}`, normalizePrivateKey(key), true));
    if (pwd) prefix.push("sshpass", "-f", await secretFile(`pw_${tag}`, pwd, false));
    if (pwd && !key) keyOpt.push("-o", "PubkeyAuthentication=no");
    return { prefix, keyOpt };
  };

  const proxy: string[] = [];
  if (dest.jumpHost) {
    const j = await hop("jump", dest.jumpPrivateKey || dest.privateKey, dest.jumpPassword || dest.password);
    const jumpCmd = [
      ...j.prefix,
      "ssh",
      ...j.keyOpt,
      ...SSH_OPTS(knownHosts),
      "-W",
      "%h:%p",
      "-p",
      String(dest.jumpPort),
      `${dest.jumpUsername || dest.username}@${dest.jumpHost}`,
    ].join(" ");
    proxy.push("-o", `ProxyCommand=${jumpCmd}`);
  }

  const t = await hop("target", dest.privateKey, dest.password);
  const sftpTokens = [
    ...t.prefix,
    "ssh",
    ...t.keyOpt,
    ...SSH_OPTS(knownHosts),
    ...proxy,
    "-p",
    String(dest.port),
    `${dest.username}@${dest.host}`,
    "-s",
    "sftp",
  ];

  // restic parses the `-o sftp.command=…` value (CSV) and shell-splits it before
  // exec; the embedded quotes a bastion ProxyCommand needs break that parser.
  // Sidestep it: write the whole ssh invocation to an executable script and give
  // restic only the script's (space-free) path.
  const connect = join(tmp, "connect.sh");
  await writeFile(connect, `#!/bin/sh\nexec ${sftpTokens.map(shq).join(" ")}\n`, { mode: 0o700 });

  env.RESTIC_REPOSITORY = `sftp:${dest.username}@${dest.host}:${posix.join(dest.basePath, "restic-repo")}`;
  return {
    env,
    args: ["-o", `sftp.command=${connect}`],
    sftp: { user: dest.username, host: dest.host, port: dest.port, path: posix.join(dest.basePath, "restic-repo"), connect },
    paths: [tmp],
    cleanup: async () => {
      // The keys ssh accepted (known, or learned now), reported with the result.
      const text = await readFile(knownHosts, "utf8").catch(() => "");
      for (const e of parseKnownHosts(text)) {
        const [h, p] = [e.id.slice(0, e.id.lastIndexOf(":")), Number(e.id.slice(e.id.lastIndexOf(":") + 1))];
        recordHostKey(h, p, e.key);
      }
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/**
 * Build a restic context for a destination, run `fn` with it, and always clean
 * up the temp key/password files afterwards. Use this instead of calling
 * `resticContext` + `cleanup()` by hand so cleanup can't be forgotten.
 */
export async function withResticCtx<T>(
  dest: ResolvedDestination,
  password: string,
  fn: (ctx: ResticCtx) => Promise<T>,
  tmpBase?: string,
): Promise<T> {
  const ctx = await resticContext(dest, password, tmpBase);
  try {
    return await fn(ctx);
  } finally {
    await ctx.cleanup();
  }
}

/**
 * How long a command waits for a lock held by another one (`--retry-lock`)
 * instead of failing at once: a prune right after a backup otherwise collides
 * with the mirror reading the same repository.
 */
export const LOCK_WAIT = "30m";

/**
 * restic's own limit: a lock older than this belongs to a process that is gone
 * (a running command refreshes its lock every 5 minutes, and stops if it can't).
 */
const STALE_LOCK_MS = 30 * 60_000;

const DURATION_PART = /([\d.]+)(ns|us|µs|ms|h|m|s)/g;
const DURATION_UNIT_MS: Record<string, number> = { ns: 1e-6, us: 1e-3, "µs": 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/**
 * How old the lock that refused a command is, from restic's error ("lock was
 * created at 2026-01-01 03:00:00 (10h2m18.5s ago)"), or null if it wasn't one.
 */
export function refusingLockAgeMs(stderr: string): number | null {
  const m = /lock was created at [^(]*\(([^)]*) ago\)/.exec(stderr);
  if (!m) return null;
  let ms = 0;
  let parsed = false;
  for (const [, n, unit] of m[1]!.matchAll(DURATION_PART)) {
    ms += Number(n) * DURATION_UNIT_MS[unit!]!;
    parsed = true;
  }
  return parsed ? ms : null;
}

/** Was a command refused by a lock left behind by a process that is gone? */
export function refusedByStaleLock(stderr: string): boolean {
  const age = refusingLockAgeMs(stderr);
  return age !== null && age >= STALE_LOCK_MS;
}

/**
 * Run a restic command, buffering stdout/stderr. Global ctx args come first.
 * Refused by a stale lock (after waiting for it), the stale locks are removed
 * and the command run once more.
 */
export async function restic(ctx: ResticCtx, args: string[]): Promise<ResticRun> {
  const run = () => {
    const watch = lockWatcher(ctx);
    return runCapture(RESTIC, [...ctx.args, ...args], { env: ctx.env, onStderr: watch, onStdout: watch });
  };
  const r = await run();
  if (r.code !== 0) r.stderr = explainHostKey(r.stderr);
  if (r.code === 0 || !refusedByStaleLock(r.stderr)) return r;
  const { resticUnlock } = await import("./restic-helper.js");
  await resticUnlock(ctx, agentWorkDir());
  return run();
}

/** ssh refused the host key the controller knows: say so first (its own
 * message, with the offered fingerprint, follows). */
export function explainHostKey(stderr: string): string {
  if (!/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(stderr)) return stderr;
  return (
    "The SSH server's host key isn't the one CBM knows for it: connection refused. If the server was reinstalled " +
    "or its key rotated, forget the known key on the Destinations page (the next connection learns the new one). " +
    stderr
  );
}

// Serialise repo initialisation per repository so concurrent jobs (the agent
// runs several at once) don't race to `restic init` a brand-new repo.
const ensuring = new Map<string, Promise<void>>();

/** Initialise the repo if it doesn't exist yet (idempotent, race-safe). */
export async function resticEnsureRepo(ctx: ResticCtx): Promise<void> {
  const repo = ctx.env.RESTIC_REPOSITORY ?? "";
  const existing = ensuring.get(repo);
  if (existing) return existing;
  const p = (async () => {
    const check = await restic(ctx, ["cat", "config", "--no-lock"]);
    if (check.code === 0) return;
    const init = await restic(ctx, ["init"]);
    if (init.code !== 0 && !/already initialized|already exists|config already/i.test(init.stderr)) {
      throw new Error(`restic init failed: ${init.stderr.slice(0, 500)}`);
    }
  })().finally(() => ensuring.delete(repo));
  ensuring.set(repo, p);
  return p;
}

/** The snapshot id in `restic backup --json` output (its summary line), if any. */
export function backupSummaryId(stdout: string): string | null {
  for (const line of stdout.split("\n").reverse()) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      const obj = JSON.parse(s);
      if (obj.message_type === "summary" && obj.snapshot_id) return obj.snapshot_id as string;
    } catch {
      /* ignore non-JSON lines */
    }
  }
  return null;
}

/**
 * Back up a staging directory into the repo, tagged so it can be found later.
 * Returns the new restic snapshot id.
 */
export async function resticBackupDir(ctx: ResticCtx, dir: string, tags: string[]): Promise<string> {
  const args = ["backup", dir, "--host", "cbm", "--json", "--retry-lock", LOCK_WAIT];
  for (const t of tags) args.push("--tag", t);
  const r = await restic(ctx, args);
  if (r.code !== 0) throw new Error(`restic backup failed: ${r.stderr.slice(0, 500)}`);
  const id = backupSummaryId(r.stdout);
  if (!id) throw new Error("restic backup did not report a snapshot id");
  return id;
}

/**
 * Restore a specific restic snapshot id into targetRoot; returns the directory
 * that holds the restored manifest.json (restic recreates the original absolute
 * paths under the target, so we locate the manifest by scanning).
 */
export async function resticRestoreById(ctx: ResticCtx, snapshotId: string, targetRoot: string): Promise<string> {
  const r = await restic(ctx, ["restore", snapshotId, "--target", targetRoot, "--retry-lock", LOCK_WAIT]);
  if (r.code !== 0) throw new Error(`restic restore failed: ${r.stderr.slice(0, 500)}`);
  const found = await findManifestDir(targetRoot);
  if (!found) throw new Error("restic restore produced no manifest.json");
  return found;
}

/** Forget specific snapshots by id and (unless `prune` is false) prune freed data. */
export async function resticForget(ctx: ResticCtx, snapshotIds: string[], prune = true, lockWait = LOCK_WAIT): Promise<void> {
  if (snapshotIds.length === 0) return;
  const r = await restic(ctx, ["forget", ...snapshotIds, ...(prune ? ["--prune"] : []), "--retry-lock", lockWait]);
  if (r.code !== 0) throw new Error(`restic forget failed: ${r.stderr.slice(0, 500)}`);
}

/**
 * Integrity check of the whole repository (`restic check`): verifies the index,
 * that every referenced pack exists, and the tree structure. When
 * `readDataSubset` is given (e.g. "5%" or "100%"), restic also re-reads and
 * re-hashes that share of the pack data to catch silent on-disk corruption.
 * Returns { ok, detail } rather than throwing, so the caller can report it.
 */
export async function resticCheck(ctx: ResticCtx, readDataSubset?: string): Promise<{ ok: boolean; detail: string }> {
  // With its lock - an exclusive one: a prune running under a lock-free check
  // deletes the packs it repacked while the check still goes by the index it
  // loaded, and a backup saves snapshots whose trees aren't in it - a damaged
  // repository that isn't. Nothing else can use the repository meanwhile: the
  // controller holds its backups back until the check is over (job-order).
  const args = ["check", "--retry-lock", LOCK_WAIT];
  if (readDataSubset) args.push(`--read-data-subset=${readDataSubset}`);
  const r = await restic(ctx, args);
  const out = `${r.stdout}\n${r.stderr}`.trim();
  // `restic check` exits non-zero on any error; the last lines carry the reason.
  const detail = out.split("\n").slice(-6).join("\n").slice(0, 800);
  return { ok: r.code === 0, detail: r.code === 0 ? "no errors" : detail || "restic check failed" };
}

/**
 * Bytes the repository really stores for its snapshots (deduplicated and
 * compressed: `restic stats --mode raw-data`) - all of them, or those tagged
 * `tag`. Data shared by several snapshots counts once.
 */
export async function resticRawSize(ctx: ResticCtx, tag?: string): Promise<number> {
  const args = ["stats", "--mode", "raw-data", "--json", "--no-lock", ...(tag ? ["--tag", tag, "--host", "cbm"] : [])];
  const r = await restic(ctx, args);
  if (r.code !== 0) throw new Error(`restic stats failed: ${r.stderr.slice(0, 300)}`);
  const line = r.stdout.trim().split("\n").reverse().find((l) => l.trim().startsWith("{"));
  const size = line ? Number((JSON.parse(line) as { total_size?: number }).total_size ?? 0) : NaN;
  if (!Number.isFinite(size)) throw new Error("restic stats reported no size");
  return size;
}

/** A backup's first pass (tag pass:warm) is kept as its final pass's parent:
 * dropped by a later prune once older than this - never while a backup that
 * started from it may still be running. */
export const WARM_SNAPSHOT_MAX_AGE_MS = 24 * 3600_000;

/** First-pass snapshots old enough to drop (see WARM_SNAPSHOT_MAX_AGE_MS). */
export function staleWarmIds(snapshots: Array<{ id?: string; time?: string }>, now = Date.now()): string[] {
  return snapshots
    .filter((s) => s.id && s.time && now - Date.parse(s.time) > WARM_SNAPSHOT_MAX_AGE_MS)
    .map((s) => s.id!);
}

export async function resticStaleWarmIds(ctx: ResticCtx): Promise<string[]> {
  const r = await restic(ctx, ["snapshots", "--no-lock", "--json", "--tag", "pass:warm"]);
  if (r.code !== 0) return [];
  try {
    return staleWarmIds(JSON.parse(r.stdout) as Array<{ id?: string; time?: string }>);
  } catch {
    return [];
  }
}

/* ------------------------- restic copy (mirrors) ------------------------- */

/** Environment variables that tell restic how to reach a repository (besides
 * its location and password): one restic process has one value for each. */
const BACKEND_ENV = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION", "AWS_SESSION_TOKEN"];

/** The URL restic is given for an SFTP repository in a copy: with its port, so
 * the ssh it runs says which server it means (see resticCopyContext). */
const sftpUrl = (s: NonNullable<ResticCtx["sftp"]>) => `sftp://${s.user}@${s.host}:${s.port}/${s.path.startsWith("/") ? "" : "/"}${s.path}`;

/**
 * One context in which restic opens two repositories, for `restic copy` from
 * `src` into `dst` (the RESTIC_FROM_* variables name the source). Their SFTP
 * connections can't both go through the global `-o sftp.command`: restic then
 * runs plain `ssh <host> -p <port> -l <user> -s sftp`, and an `ssh` placed first
 * in PATH hands each one to its own repository's connect script. Null when one
 * process can't reach both - two S3 repositories with different credentials
 * (restic reads a single set of AWS_* variables).
 */
export async function resticCopyContext(
  src: ResolvedDestination,
  srcPassword: string,
  dst: ResolvedDestination,
  dstPassword: string,
  tmpBase = tmpdir(),
): Promise<ResticCtx | null> {
  const a = await resticContext(src, srcPassword, tmpBase);
  const b = await resticContext(dst, dstPassword, tmpBase);
  const cleanup = async () => {
    await a.cleanup();
    await b.cleanup();
  };
  for (const k of BACKEND_ENV) {
    if (a.env[k] !== undefined && b.env[k] !== undefined && a.env[k] !== b.env[k]) {
      await cleanup();
      return null;
    }
  }
  const env: NodeJS.ProcessEnv = { ...b.env };
  for (const k of BACKEND_ENV) if (a.env[k] !== undefined) env[k] = a.env[k];
  env.RESTIC_FROM_REPOSITORY = a.sftp ? sftpUrl(a.sftp) : a.env.RESTIC_REPOSITORY;
  env.RESTIC_FROM_PASSWORD = srcPassword;
  if (b.sftp) env.RESTIC_REPOSITORY = sftpUrl(b.sftp);
  const routes = [a.sftp, b.sftp].filter((x): x is NonNullable<ResticCtx["sftp"]> => !!x);
  const paths = [...a.paths, ...b.paths];
  let dispatchDir: string | undefined;
  if (routes.length) {
    dispatchDir = await mkdtemp(join(tmpBase, "cbm-ssh-"));
    const cases = routes.map((r) => `  ${shq(`${r.user}@${r.host}:${r.port}`)}) exec ${shq(r.connect)} ;;`).join("\n");
    // The connect scripts run the real ssh: they get the PATH without this one.
    await writeFile(
      join(dispatchDir, "ssh"),
      `#!/bin/sh\n# restic runs: ssh <host> [-p <port>] -l <user> -s sftp\nPATH=${shq(env.PATH ?? "")}; export PATH\n` +
        `h="$1"; shift; u=""; p=22\n` +
        `while [ $# -gt 0 ]; do case "$1" in -l) u="$2"; shift 2 ;; -p) p="$2"; shift 2 ;; *) shift ;; esac; done\n` +
        `case "$u@$h:$p" in\n${cases}\nesac\necho "cbm: no connection for $u@$h:$p" >&2\nexit 255\n`,
      { mode: 0o700 },
    );
    env.PATH = `${dispatchDir}:${env.PATH ?? ""}`;
    paths.push(dispatchDir);
  }
  return {
    env,
    args: [],
    paths,
    cleanup: async () => {
      await cleanup();
      if (dispatchDir) await rm(dispatchDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/** Initialise the copy's target, if it doesn't exist yet, with the source's
 * chunker parameters: both then cut files the same way and share their blocks. */
export async function resticInitCopyTarget(ctx: ResticCtx): Promise<boolean> {
  const { RESTIC_FROM_REPOSITORY: _r, RESTIC_FROM_PASSWORD: _p, ...dstEnv } = ctx.env;
  const check = await runCapture(RESTIC, ["cat", "config", "--no-lock"], { env: dstEnv });
  if (check.code === 0) return false;
  const init = await restic(ctx, ["init", "--copy-chunker-params"]);
  if (init.code !== 0 && !/already initialized|already exists|config already/i.test(init.stderr)) {
    throw new Error(`restic init of the mirror target failed: ${init.stderr.slice(0, 500)}`);
  }
  return true;
}

/**
 * Copy snapshots between two repositories (`restic copy`): only the blocks the
 * target doesn't have travel - nothing is written in plaintext on the host. A
 * snapshot copied before is skipped by restic. Returns source id -> target id,
 * read from the target's snapshots (each records its `original`).
 */
export async function resticCopy(ctx: ResticCtx, ids: string[], lockWait = LOCK_WAIT): Promise<Map<string, string>> {
  const r = await restic(ctx, ["copy", ...ids, "--retry-lock", lockWait]);
  if (r.code !== 0) throw new Error(`restic copy failed: ${(r.stderr || r.stdout).trim().slice(-500)}`);
  const { RESTIC_FROM_REPOSITORY: _r, RESTIC_FROM_PASSWORD: _p, ...dstEnv } = ctx.env;
  const list = await runCapture(RESTIC, ["snapshots", "--json", "--no-lock"], { env: dstEnv });
  if (list.code !== 0) throw new Error(`restic snapshots on the mirror target failed: ${list.stderr.slice(0, 300)}`);
  return copiedIds(JSON.parse(list.stdout || "[]") as Array<{ id?: string; original?: string }>, ids);
}

/** Source id -> id of its copy, among a target's snapshots (matched on `original`; short ids accepted). */
export function copiedIds(snapshots: Array<{ id?: string; original?: string }>, ids: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of ids) {
    const copy = snapshots.find((s) => s.original && s.id && (s.original === id || s.original.startsWith(id)));
    if (copy?.id) out.set(id, copy.id);
  }
  return out;
}

/** List all snapshot ids currently in the repo (full + short ids). */
export async function resticListSnapshotIds(ctx: ResticCtx): Promise<Set<string>> {
  const r = await restic(ctx, ["snapshots", "--no-lock", "--json"]);
  if (r.code !== 0) throw new Error(`restic snapshots failed: ${r.stderr.slice(0, 300)}`);
  const ids = new Set<string>();
  try {
    for (const s of JSON.parse(r.stdout) as Array<{ id?: string; short_id?: string }>) {
      if (s.short_id) ids.add(s.short_id);
      if (s.id) ids.add(s.id);
    }
  } catch {
    /* empty repo prints [] */
  }
  return ids;
}

/** Recursively find the directory containing a manifest.json under root. */
async function findManifestDir(root: string): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && e.name === "manifest.json") return root;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const found = await findManifestDir(join(root, e.name));
      if (found) return found;
    }
  }
  return null;
}
