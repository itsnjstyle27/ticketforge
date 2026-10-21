import { db } from "../infra/db.js";

/**
 * Container health check for the worker, which serves no HTTP. A worker that is "running" but failing
 * every cycle is worse than one that crashed, because nothing alerts: so health means "wrote a
 * heartbeat recently", not "process exists".
 */
const beat = await db.workerHeartbeat.findUnique({ where: { name: "worker" }, select: { beatAt: true } }).catch(() => null);
await db.$disconnect().catch(() => undefined);
process.exit(beat && Date.now() - beat.beatAt.getTime() < 60_000 ? 0 : 1);
