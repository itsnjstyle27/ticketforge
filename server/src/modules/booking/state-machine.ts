import { type BookingStatus, canTransition } from "@ticketforge/shared";
import { ConflictError } from "../../errors.js";

/**
 * Enforce the booking lifecycle in code, not by convention. Re-applying the current state is a no-op
 * (confirmation runs twice by design), so every caller inherits idempotence from the guard itself.
 */
export function assertTransition(from: BookingStatus, to: BookingStatus): void {
  if (!canTransition(from, to)) {
    throw new ConflictError(`Illegal booking transition: ${from} -> ${to}`, { from, to }, "ILLEGAL_TRANSITION");
  }
}
