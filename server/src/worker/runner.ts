import { performance } from "node:perf_hooks";
import { logger } from "../infra/logger.js";

interface Job {
  name: string;
  intervalMs: number;
  fn: () => Promise<unknown>;
  timer: NodeJS.Timeout | null;
  running: Promise<void> | null;
  rerun: boolean;
  last: { at: string; ok: boolean; ms: number } | null;
}

/**
 * A minimal scheduler: each job runs on its interval, never overlaps itself, and can be triggered
 * early (the outbox dispatcher is woken by LISTEN/NOTIFY the moment an event commits).
 *
 * No queue library: every job here is an idempotent poll of PostgreSQL, and the outbox table itself
 * is the durable queue. The jobs use SKIP LOCKED, so running two workers is safe, just wasteful.
 */
export class JobRunner {
  private readonly jobs = new Map<string, Job>();
  private stopped = true;

  every(name: string, intervalMs: number, fn: () => Promise<unknown>) {
    this.jobs.set(name, { name, intervalMs, fn, timer: null, running: null, rerun: false, last: null });
  }

  start() {
    this.stopped = false;
    for (const job of this.jobs.values()) this.schedule(job, 0);
  }

  /** Run as soon as possible; if already running, run once more right after. */
  trigger(name: string) {
    const job = this.jobs.get(name);
    if (!job || this.stopped) return;
    if (job.running) {
      job.rerun = true;
      return;
    }
    this.schedule(job, 0);
  }

  private schedule(job: Job, delay: number) {
    if (this.stopped) return;
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => void this.run(job), delay);
  }

  private async run(job: Job) {
    job.timer = null;
    if (job.running || this.stopped) return;
    const started = performance.now();
    job.running = (async () => {
      try {
        const result = await job.fn();
        job.last = { at: new Date().toISOString(), ok: true, ms: Math.round(performance.now() - started) };
        if (result && typeof result === "object" && Object.values(result).some((v) => typeof v === "number" && v > 0)) {
          logger.info({ job: job.name, ...result }, "job run");
        }
      } catch (err) {
        job.last = { at: new Date().toISOString(), ok: false, ms: Math.round(performance.now() - started) };
        logger.error({ err, job: job.name }, "job failed");
      }
    })();
    await job.running;
    job.running = null;
    if (job.rerun) {
      job.rerun = false;
      this.schedule(job, 0);
    } else {
      this.schedule(job, job.intervalMs);
    }
  }

  status(): Record<string, Job["last"]> {
    return Object.fromEntries([...this.jobs.values()].map((j) => [j.name, j.last]));
  }

  async stop() {
    this.stopped = true;
    for (const job of this.jobs.values()) if (job.timer) clearTimeout(job.timer);
    await Promise.allSettled([...this.jobs.values()].map((j) => j.running));
  }
}
