import { PrismaPg } from "@prisma/adapter-pg";
import { config } from "../config.js";
import { Prisma, PrismaClient } from "../generated/prisma/client.js";

// BIGINT ids have no JSON representation and JSON.stringify throws on them. Serialise as strings,
// registered once at import so every response is safe.
(BigInt.prototype as unknown as { toJSON(): string }).toJSON = function toJSON(this: bigint) {
  return this.toString();
};

export type Tx = Prisma.TransactionClient;
export type Db = PrismaClient | Tx;

function createClient(): PrismaClient {
  const adapter = new PrismaPg({
    connectionString: config.databaseUrl,
    // Pin the pool size. Deriving it from CPU count is how two processes on a 16-core box quietly
    // open 66 connections; and in tests a CI runner's 2 cores would narrow the race window.
    max: config.databasePoolSize,
    // Waiting longer than this for a connection means contention is pathological: fail fast.
    connectionTimeoutMillis: 5_000,
    // Sessions in UTC so NOW() and JS Dates agree. The idle-in-transaction timeout is a safety net:
    // a transaction held open across I/O (the classic pool-exhaustion bug) is killed, not left to
    // hold row locks while the stadium queues behind it.
    options: "-c TimeZone=UTC -c idle_in_transaction_session_timeout=30000",
  });
  // Errors are not logged here: callers translate expected ones (a unique violation is often a
  // designed outcome) and the HTTP error handler logs the rest with the request id attached.
  return new PrismaClient({ adapter, log: [{ emit: "stdout", level: "warn" }] });
}

// tsx watch re-imports modules on save; cache on globalThis so each reload does not open a new pool.
const globalForPrisma = globalThis as unknown as { __ticketforgePrisma?: PrismaClient };
export const db: PrismaClient = globalForPrisma.__ticketforgePrisma ?? createClient();
if (!config.isProd) globalForPrisma.__ticketforgePrisma = db;

export interface TransactionOptions {
  isolationLevel?: Prisma.TransactionIsolationLevel;
  timeoutMs?: number;
  maxWaitMs?: number;
}

/** Interactive transaction, READ COMMITTED unless stated: every lock site re-reads under FOR UPDATE. */
export function transaction<T>(fn: (tx: Tx) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
  return db.$transaction(fn, {
    isolationLevel: options.isolationLevel ?? Prisma.TransactionIsolationLevel.ReadCommitted,
    timeout: options.timeoutMs ?? 10_000,
    maxWait: options.maxWaitMs ?? 5_000,
  });
}

/**
 * The PostgreSQL SQLSTATE behind an error, wherever the driver adapter put it. Returns null for
 * errors that did not come from the database.
 */
export function sqlState(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const e = error as { code?: unknown; meta?: Record<string, unknown>; cause?: unknown; message?: unknown };
  const candidates: unknown[] = [
    e.meta?.code,
    (e.meta?.driverAdapterError as { cause?: { originalCode?: unknown } } | undefined)?.cause?.originalCode,
    typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : undefined,
    (e.cause as { code?: unknown; originalCode?: unknown } | undefined)?.originalCode,
    (e.cause as { code?: unknown } | undefined)?.code,
  ];
  for (const c of candidates) if (typeof c === "string" && /^[0-9A-Z]{5}$/.test(c)) return c;
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === "P2002") return "23505";
    if (e.code === "P2034") return "40001";
  }
  const match = typeof e.message === "string" ? /\b(40001|40P01|23505|23514|55P03|57014)\b/.exec(e.message) : null;
  return match?.[1] ?? null;
}

export const isUniqueViolation = (error: unknown) => sqlState(error) === "23505";
export const isCheckViolation = (error: unknown) => sqlState(error) === "23514";
export const isSerializationFailure = (error: unknown) => sqlState(error) === "40001";
export const isDeadlock = (error: unknown) => sqlState(error) === "40P01";
/** lock_timeout (55P03) or statement_timeout (57014). */
export const isLockTimeout = (error: unknown) => ["55P03", "57014"].includes(sqlState(error) ?? "");

export { Prisma };
