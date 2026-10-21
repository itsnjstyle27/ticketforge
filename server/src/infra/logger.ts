import { createRequire } from "node:module";
import { type DestinationStream, pino } from "pino";
import { config } from "../config.js";

/**
 * Structured logging. Newline-delimited JSON in production (aggregators parse it), pretty output in
 * development. Redaction happens here, at the logger, because call-site discipline always fails: a
 * logged Authorization header is a working credential sitting in the log store.
 *
 * Development pretty-printing runs in-process and synchronously rather than as a pino transport: a
 * transport is a worker thread, and under a watch-mode loader on Windows it can deadlock with the
 * synchronous flush pino performs on exit. pino-pretty is a dev dependency, so production never
 * loads it.
 */
function devStream(): DestinationStream | undefined {
  if (config.env !== "development") return undefined;
  try {
    const pretty = createRequire(import.meta.url)("pino-pretty") as (options: Record<string, unknown>) => DestinationStream;
    return pretty({ colorize: true, translateTime: "SYS:HH:MM:ss", ignore: "pid,hostname,service", sync: true });
  } catch {
    return undefined; // not installed (e.g. a production image run with NODE_ENV=development)
  }
}

export const logger = pino(
  {
    level: config.logLevel,
    base: { service: process.env.TF_PROCESS ?? "ticketforge-api" },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'res.headers["set-cookie"]',
        "*.password",
        "*.passwordHash",
        "*.tokenHash",
        "*.refreshToken",
        "*.accessToken",
        "*.razorpay_signature",
        "*.qrPayload",
      ],
      censor: "[REDACTED]",
    },
  },
  devStream(),
);

export type Logger = typeof logger;
