import { execSync } from "node:child_process";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import pg from "pg";

/** Once per run: make sure the test database is reachable and fully migrated. */
export default async function setup() {
  loadEnv({ path: path.resolve(import.meta.dirname, "../../../.env"), quiet: true });
  const url = process.env.DATABASE_URL_TEST || "postgresql://ticketforge:ticketforge@127.0.0.1:5432/ticketforge_test";
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
  try {
    await client.connect();
  } catch (err) {
    throw new Error(
      `Cannot reach the test database at ${url.replace(/:[^:@/]+@/, ":***@")}.\n` +
        "Start PostgreSQL first: `pnpm services:local` (embedded, no Docker) or `docker compose up -d`.\n" +
        `(${(err as Error).message})`,
      { cause: err },
    );
  } finally {
    await client.end().catch(() => undefined);
  }
  // migrate deploy, not migrate dev: applies existing migrations, never generates or prompts.
  execSync("prisma migrate deploy", { cwd: path.resolve(import.meta.dirname, "../.."), env: { ...process.env, DATABASE_URL: url, DATABASE_DIRECT_URL: url }, stdio: "pipe" });
}
