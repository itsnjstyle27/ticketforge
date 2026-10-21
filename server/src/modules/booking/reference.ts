import { randomInt } from "node:crypto";

/**
 * Booking references: random, never sequential. A sequence leaks total volume to anyone who books
 * twice a week apart and invites enumeration of other people's bookings. 10 symbols from a 32-symbol
 * alphabet is 50 bits; the column is UNIQUE, so a collision is caught, never silently overwritten.
 * The alphabet drops I, O, 0 and 1: nobody reading a reference over the phone should have to ask.
 */
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export function generateReference(): string {
  let out = "TF-";
  for (let i = 0; i < 10; i++) {
    out += ALPHABET[randomInt(ALPHABET.length)];
    if (i === 4) out += "-";
  }
  return out; // e.g. TF-A7K2M-9PQR3
}
