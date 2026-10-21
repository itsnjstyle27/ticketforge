/**
 * Typed application errors. The status codes are part of the design:
 * - a taken seat is 409 Conflict (the request was fine; the world disagrees with it), not 400;
 * - an expired hold is 410 Gone (it existed and no longer does);
 * - "not yours" is 404, never 403, so ids cannot be enumerated (IDOR).
 */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
    /** Operational = expected failure (logged at warn). Non-operational = a bug (logged at error). */
    public readonly isOperational = true,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(400, "BAD_REQUEST", message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Authentication required") {
    super(401, "UNAUTHORIZED", message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "You do not have permission to do that", code = "FORBIDDEN") {
    super(403, code, message);
  }
}

export class EmailNotVerifiedError extends ForbiddenError {
  constructor() {
    super("Verify your email address before booking. Check your inbox for the link.", "EMAIL_NOT_VERIFIED");
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string) {
    super(404, "NOT_FOUND", `${resource} not found`);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, code = "CONFLICT") {
    super(409, code, message, details);
  }
}

export class GoneError extends AppError {
  constructor(message: string) {
    super(410, "GONE", message);
  }
}

export class PaymentRequiredError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(402, "PAYMENT_ERROR", message, details);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(retryAfterSeconds: number) {
    super(429, "RATE_LIMITED", "Too many requests. Please slow down.", { retryAfterSeconds });
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message: string) {
    super(503, "UNAVAILABLE", message);
  }
}

export class InternalError extends AppError {
  constructor(message = "Something went wrong") {
    super(500, "INTERNAL", message, undefined, false);
  }
}
