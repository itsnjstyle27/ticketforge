import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

/**
 * Metrics in the system's own terms, not just generic HTTP numbers. Buckets sit around the latency
 * targets (seat map p99 < 150 ms, hold p99 < 300 ms under contention) so percentiles have resolution
 * exactly where the objectives are.
 */
export const registry = new Registry();
collectDefaultMetrics({ register: registry });

export const httpDuration = new Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route", "status"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.3, 0.5, 1, 2.5],
  registers: [registry],
});

export const holdAttempts = new Counter({
  name: "hold_attempts_total",
  help: "Seat hold attempts by outcome",
  labelNames: ["outcome"], // success | conflict | fast_reject | rate_limited | error
  registers: [registry],
});

export const holdDuration = new Histogram({
  name: "hold_transaction_duration_seconds",
  help: "Time inside the hold transaction, including lock wait",
  labelNames: ["mode"],
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.3, 0.5, 1, 5],
  registers: [registry],
});

export const serializationRetries = new Counter({
  name: "hold_serialization_retries_total",
  help: "40001 retries in optimistic mode",
  registers: [registry],
});

export const paymentOutcomes = new Counter({
  name: "payment_outcomes_total",
  help: "Payment outcomes",
  labelNames: ["outcome"], // captured | replayed | failed | orphaned | amount_mismatch
  registers: [registry],
});

/** Should be zero forever. Non-zero means a lock site was written without ORDER BY id. */
export const deadlocks = new Counter({
  name: "database_deadlocks_total",
  help: "Deadlocks detected (should always be zero)",
  registers: [registry],
});

export const wsConnections = new Gauge({
  name: "websocket_connections",
  help: "Connected Socket.IO clients on this node",
  registers: [registry],
});

export const wsDroppedDeltas = new Counter({
  name: "websocket_dropped_deltas_total",
  help: "Seat deltas dropped for slow clients (they re-sync from the snapshot)",
  registers: [registry],
});

/**
 * The most important business metric: converted holds / holds, recent window. It falls when checkout
 * breaks (a payment script blocked by CSP, a redirect failing) before any error rate moves.
 */
export const holdConversion = new Gauge({
  name: "hold_conversion_ratio",
  help: "Converted holds / total holds over the last 15 minutes",
  registers: [registry],
});
