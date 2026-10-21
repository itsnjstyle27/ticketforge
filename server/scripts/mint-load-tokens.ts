/**
 * Prepare a k6 run: create N verified load-test accounts, mint an access token for each, and write
 * them to load/tokens.json (gitignored). Each virtual user needs its own account: the per-user hold
 * limit and rate limit would otherwise turn the test into a test of those limits.
 *
 *   pnpm load:tokens -- --users 500
 *
 * Tokens live JWT_ACCESS_TTL_SECONDS (15 minutes by default): mint right before the run. Point it at
 * a disposable database, never at production.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { db } from "../src/infra/db.js";
import { hashPassword } from "../src/modules/auth/password.js";
import { signAccessToken } from "../src/modules/auth/tokens.js";

const i = process.argv.indexOf("--users");
const count = i > 0 ? Number(process.argv[i + 1]) : 500;

const hash = await hashPassword(`load-${Date.now()}-not-a-login`);
const prefix = `load-${Date.now()}-`;
await db.user.createMany({ data: Array.from({ length: count }, (_, n) => ({ email: `${prefix}${n}@load.local`, fullName: `Load ${n}`, passwordHash: hash, emailVerifiedAt: new Date() })) });
const users = await db.user.findMany({ where: { email: { startsWith: prefix } }, select: { id: true } });
const tokens = await Promise.all(users.map(async (u) => (await signAccessToken({ id: u.id, role: "USER", emailVerified: true })).token));

const out = path.resolve(import.meta.dirname, "../../load/tokens.json");
writeFileSync(out, JSON.stringify(tokens));
const schedules = await db.eventSchedule.findMany({
  where: { status: "ON_SALE", salesOpenAt: { lte: new Date() } },
  orderBy: { totalSeats: "desc" },
  take: 3,
  select: { id: true, totalSeats: true, event: { select: { title: true } } },
});
console.log(`Wrote ${tokens.length} tokens to ${out}`);
console.log("Largest on-sale schedules (pass one as SCHEDULE_ID):");
for (const s of schedules) console.log(`  ${s.id}  ${s.totalSeats} seats  ${s.event.title}`);
await db.$disconnect();
