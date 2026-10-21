import path from "node:path";
import { config as loadEnv } from "dotenv";
import { z } from "zod";

/**
 * Configuration: validated once at boot. A missing variable becoming `undefined` and surfacing as
 * a signature failure during a real payment is the worst kind of bug, so refuse to start instead.
 */
// .env lives at the repository root. In containers the platform injects variables and no file exists.
loadEnv({ path: path.resolve(import.meta.dirname, "../../.env"), quiet: true });

const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const secret = z.string().min(32, "must be at least 32 characters (generate with `pnpm setup:env`)");
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: int(1, 65_535).default(4000),
    API_BASE_URL: z.url().default("http://localhost:4000"),
    CLIENT_ORIGIN: z.url().default("http://localhost:5173"),

    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, "must be a postgresql:// URL"),
    DATABASE_POOL_SIZE: int(1, 200).default(20),
    /** Direct (non-PgBouncer) URL for LISTEN connections: transaction pooling cannot hold a LISTEN. */
    DATABASE_DIRECT_URL: z.string().regex(/^postgres(ql)?:\/\//, "must be a postgresql:// URL").optional(),
    REDIS_URL: z.string().regex(/^rediss?:\/\//, "must be a redis:// URL").optional(),

    JWT_ACCESS_SECRET: secret,
    TICKET_QR_SECRET: secret,
    TICKET_QR_SECRET_PREVIOUS: secret.optional(),
    EMAIL_TOKEN_SECRET: secret,
    JWT_ACCESS_TTL_SECONDS: int(60, 3600).default(900),
    REFRESH_TOKEN_TTL_SECONDS: int(3600, 60 * 24 * 3600).default(604_800),
    REQUIRE_EMAIL_VERIFICATION: bool.default(true),
    RATE_LIMIT_LOGIN_PER_MIN: int(1, 1000).default(5),

    HOLD_TTL_SECONDS: int(30, 1800).default(480),
    MAX_SEATS_PER_HOLD: int(1, 20).default(8),
    MAX_ACTIVE_HOLDS_PER_USER: int(1, 20).default(2),
    RATE_LIMIT_HOLD_PER_MIN: int(1, 100_000).default(10),
    CONCURRENCY_MODE: z.enum(["pessimistic", "optimistic"]).default("pessimistic"),

    PAYMENT_PROVIDER: z.enum(["mock", "razorpay"]).default("mock"),
    MOCK_PAYMENT_SECRET: secret.optional(),
    MOCK_WEBHOOK_DELAY_MS: int(-1, 600_000).default(1500),
    UNSAFE_ALLOW_MOCK_PAYMENTS: bool.default(false),
    RAZORPAY_KEY_ID: z.string().min(8).optional(),
    RAZORPAY_KEY_SECRET: z.string().min(8).optional(),
    RAZORPAY_WEBHOOK_SECRET: z.string().min(8).optional(),

    EMAIL_PROVIDER: z.enum(["console", "smtp"]).default("console"),
    SMTP_URL: z.string().regex(/^smtps?:\/\//).optional(),
    MAIL_FROM: z.string().min(3).default("TicketForge <noreply@ticketforge.local>"),

    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  })
  .superRefine((env, ctx) => {
    const issue = (pathName: string, message: string) => ctx.addIssue({ code: "custom", path: [pathName], message });
    if (env.PAYMENT_PROVIDER === "razorpay") {
      for (const key of ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"] as const) {
        if (!env[key]) issue(key, "required when PAYMENT_PROVIDER=razorpay");
      }
    } else {
      if (!env.MOCK_PAYMENT_SECRET) issue("MOCK_PAYMENT_SECRET", "required when PAYMENT_PROVIDER=mock");
      if (env.NODE_ENV === "production" && !env.UNSAFE_ALLOW_MOCK_PAYMENTS) {
        issue("PAYMENT_PROVIDER", "the mock gateway signs any payment it is asked to; refused in production");
      }
    }
    if (env.EMAIL_PROVIDER === "smtp" && !env.SMTP_URL) issue("SMTP_URL", "required when EMAIL_PROVIDER=smtp");
    // One secret per purpose: compromise of one must not forge the others.
    const secrets = [env.JWT_ACCESS_SECRET, env.TICKET_QR_SECRET, env.EMAIL_TOKEN_SECRET, env.MOCK_PAYMENT_SECRET].filter(Boolean);
    if (new Set(secrets).size !== secrets.length) issue("JWT_ACCESS_SECRET", "every secret must be distinct");
  });

// Environment variables are strings; an empty `REDIS_URL=` means "not set", not "invalid URL".
const raw = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, v === "" ? undefined : v]));
const parsed = schema.safeParse(raw);

if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
  // No logger here: the logger needs config. A secondary error would hide the real one.
  const message = `Invalid environment configuration:\n${lines.join("\n")}`;
  if (process.env.VITEST) throw new Error(message);
  console.error(message);
  process.exit(1);
}

const env = parsed.data;

export const config = {
  env: env.NODE_ENV,
  isProd: env.NODE_ENV === "production",
  isTest: env.NODE_ENV === "test",
  port: env.PORT,
  apiBaseUrl: env.API_BASE_URL.replace(/\/$/, ""),
  clientOrigin: env.CLIENT_ORIGIN.replace(/\/$/, ""),
  databaseUrl: env.DATABASE_URL,
  databasePoolSize: env.DATABASE_POOL_SIZE,
  databaseDirectUrl: env.DATABASE_DIRECT_URL ?? env.DATABASE_URL,
  redisUrl: env.REDIS_URL,
  auth: {
    accessSecret: env.JWT_ACCESS_SECRET,
    accessTtlSeconds: env.JWT_ACCESS_TTL_SECONDS,
    refreshTtlSeconds: env.REFRESH_TOKEN_TTL_SECONDS,
    emailTokenSecret: env.EMAIL_TOKEN_SECRET,
    requireEmailVerification: env.REQUIRE_EMAIL_VERIFICATION,
    loginPerMinute: env.RATE_LIMIT_LOGIN_PER_MIN,
  },
  inventory: {
    holdTtlSeconds: env.HOLD_TTL_SECONDS,
    maxSeatsPerHold: env.MAX_SEATS_PER_HOLD,
    maxActiveHoldsPerUser: env.MAX_ACTIVE_HOLDS_PER_USER,
    holdsPerMinute: env.RATE_LIMIT_HOLD_PER_MIN,
    concurrencyMode: env.CONCURRENCY_MODE,
  },
  tickets: {
    qrSecrets: [env.TICKET_QR_SECRET, env.TICKET_QR_SECRET_PREVIOUS].filter((s): s is string => Boolean(s)),
  },
  payments: {
    provider: env.PAYMENT_PROVIDER,
    mockSecret: env.MOCK_PAYMENT_SECRET ?? "",
    mockWebhookDelayMs: env.MOCK_WEBHOOK_DELAY_MS,
    razorpay: {
      keyId: env.RAZORPAY_KEY_ID ?? "",
      keySecret: env.RAZORPAY_KEY_SECRET ?? "",
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? "",
    },
  },
  email: { provider: env.EMAIL_PROVIDER, smtpUrl: env.SMTP_URL, from: env.MAIL_FROM },
  logLevel: env.LOG_LEVEL,
} as const;

export type Config = typeof config;
