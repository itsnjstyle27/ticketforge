import { hash, verify } from "@node-rs/argon2";

/**
 * Argon2id (the library default algorithm) with OWASP's parameters: 19 MiB memory, 2 iterations,
 * parallelism 1. Memory-hardness is the point: a GPU has thousands of cores but little memory per
 * core, so a memory cost removes the parallelism advantage that makes SHA-256 (and, less so, bcrypt)
 * cheap to brute-force. Salt and parameters are embedded in the PHC string, so raising memoryCost
 * later still verifies old hashes.
 */
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

export function hashPassword(plain: string): Promise<string> {
  return hash(plain.normalize("NFKC"), OPTIONS);
}

export async function verifyPassword(phc: string, plain: string): Promise<boolean> {
  try {
    return await verify(phc, plain.normalize("NFKC"));
  } catch {
    // A malformed stored hash must fail the login, not crash it.
    return false;
  }
}

/**
 * Hash used when the email is unknown, so "no such user" costs the same Argon2 time as "wrong
 * password" and response timing cannot enumerate registered emails.
 */
let dummy: Promise<string> | undefined;
export function dummyHash(): Promise<string> {
  dummy ??= hashPassword("timing-equaliser-not-a-real-password");
  return dummy;
}
