import { config as loadEnv } from "dotenv";
import { defineConfig } from "prisma/config";

// .env lives at the repository root, shared by the API, the worker and the tooling.
loadEnv({ path: "../.env", quiet: true });

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  datasource: {
    // `prisma generate` must work before a .env exists (postinstall, CI install step), so fall back
    // to the local-services URL. Migrate and seed read DATABASE_URL from the environment.
    // Migrations bypass PgBouncer when a direct URL is configured.
    url: process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL ?? "postgresql://ticketforge:ticketforge@127.0.0.1:5432/ticketforge",
  },
});
