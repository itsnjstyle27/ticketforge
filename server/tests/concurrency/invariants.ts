import { expect } from "vitest";
import { db } from "../../src/infra/db.js";

export interface InvariantReport {
  total: number;
  available: number;
  held: number;
  sold: number;
  blocked: number;
  violations: string[];
}

/**
 * Every system invariant, checked against the live database. Testing cannot prove the absence of
 * bugs; stating the invariants explicitly and attacking them adversarially is the next best thing.
 * One shared checker: adding an invariant here strengthens every concurrency test at once.
 *
 *   I1 no oversell     no seat sold twice; every SOLD row has exactly one booking item and vice versa
 *   I2 no leak         no seat HELD long past expiry once the sweeper has run; hold fields coherent
 *   I3 conservation    available + held + sold + blocked == total == event_schedule.total_seats
 *   I4 hold integrity  every live ACTIVE hold owns exactly seat_count rows; HELD rows belong to ACTIVE holds
 *   I5 money           every captured payment ends as a CONFIRMED (or later cancelled) booking or a refund;
 *                      sold_seats matches reality
 */
export async function checkInvariants(scheduleId: bigint, options: { afterSweep?: boolean } = {}): Promise<InvariantReport> {
  const violations: string[] = [];

  const [counts] = await db.$queryRaw<Array<{ total: bigint; available: bigint; held: bigint; sold: bigint; blocked: bigint; declared: number; sold_counter: number }>>`
    SELECT COUNT(si.id) AS total,
           COUNT(si.id) FILTER (WHERE si.status = 'AVAILABLE') AS available,
           COUNT(si.id) FILTER (WHERE si.status = 'HELD') AS held,
           COUNT(si.id) FILTER (WHERE si.status = 'SOLD') AS sold,
           COUNT(si.id) FILTER (WHERE si.status = 'BLOCKED') AS blocked,
           es.total_seats AS declared, es.sold_seats AS sold_counter
      FROM event_schedule es LEFT JOIN seat_inventory si ON si.schedule_id = es.id
     WHERE es.id = ${scheduleId}
     GROUP BY es.id`;
  const n = (v: bigint | undefined) => Number(v ?? 0);
  const report = { total: n(counts?.total), available: n(counts?.available), held: n(counts?.held), sold: n(counts?.sold), blocked: n(counts?.blocked) };

  // I3
  const parts = report.available + report.held + report.sold + report.blocked;
  if (parts !== report.total) violations.push(`I3 CONSERVATION: parts sum to ${parts}, total is ${report.total}`);
  if (counts && counts.declared !== report.total) violations.push(`I3 CONSERVATION: schedule declares ${counts.declared} seats, inventory has ${report.total}`);

  // I1: verified, not assumed. A test that trusts the thing it is testing proves nothing.
  const oversold = await db.$queryRaw<Array<{ seat_id: bigint; n: bigint }>>`
    SELECT seat_id, COUNT(*) AS n FROM seat_inventory
     WHERE schedule_id = ${scheduleId} AND status = 'SOLD' GROUP BY seat_id HAVING COUNT(*) > 1`;
  for (const o of oversold) violations.push(`I1 OVERSELL: seat ${o.seat_id} sold ${o.n} times`);
  const unpaired = await db.$queryRaw<Array<{ id: bigint }>>`
    SELECT id FROM seat_inventory WHERE schedule_id = ${scheduleId} AND status = 'SOLD' AND booking_item_id IS NULL`;
  for (const u of unpaired) violations.push(`I1 INTEGRITY: sold inventory ${u.id} has no booking item`);
  const confirmedMismatch = await db.$queryRaw<Array<{ id: bigint; items: bigint; sold: bigint }>>`
    SELECT b.id, COUNT(bi.id) AS items, COUNT(si.id) FILTER (WHERE si.status = 'SOLD') AS sold
      FROM booking b
      JOIN booking_item bi ON bi.booking_id = b.id
      LEFT JOIN seat_inventory si ON si.booking_item_id = bi.id
     WHERE b.schedule_id = ${scheduleId} AND b.status = 'CONFIRMED'
     GROUP BY b.id HAVING COUNT(bi.id) <> COUNT(si.id) FILTER (WHERE si.status = 'SOLD')`;
  for (const c of confirmedMismatch) violations.push(`I1 INTEGRITY: confirmed booking ${c.id} has ${c.items} items but ${c.sold} sold seats`);

  // I2
  const incoherent = await db.$queryRaw<Array<{ id: bigint }>>`
    SELECT id FROM seat_inventory
     WHERE schedule_id = ${scheduleId}
       AND ((status = 'HELD' AND (hold_id IS NULL OR held_until IS NULL))
         OR (status <> 'HELD' AND (hold_id IS NOT NULL OR held_until IS NOT NULL)))`;
  for (const i of incoherent) violations.push(`I2 INCOHERENT: inventory ${i.id} has inconsistent hold fields`);
  if (options.afterSweep) {
    const leaked = await db.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM seat_inventory WHERE schedule_id = ${scheduleId} AND status = 'HELD' AND held_until < now() - interval '5 seconds'`;
    for (const l of leaked) violations.push(`I2 LEAK: inventory ${l.id} still HELD past expiry after a sweep`);
  }

  // I4
  const mismatched = await db.$queryRaw<Array<{ id: bigint; declared: number; actual: bigint }>>`
    SELECT h.id, h.seat_count AS declared, COUNT(si.id) AS actual
      FROM seat_hold h LEFT JOIN seat_inventory si ON si.hold_id = h.id AND si.status = 'HELD'
     WHERE h.schedule_id = ${scheduleId} AND h.status = 'ACTIVE' AND h.expires_at > now()
     GROUP BY h.id, h.seat_count
    HAVING COUNT(si.id) <> h.seat_count`;
  for (const m of mismatched) violations.push(`I4 HOLD MISMATCH: live hold ${m.id} declares ${m.declared} seats, owns ${m.actual}`);
  const strays = await db.$queryRaw<Array<{ id: bigint; status: string }>>`
    SELECT si.id, h.status::text AS status FROM seat_inventory si JOIN seat_hold h ON h.id = si.hold_id
     WHERE si.schedule_id = ${scheduleId} AND si.status = 'HELD' AND h.status <> 'ACTIVE'`;
  for (const s of strays) violations.push(`I4 STRAY: inventory ${s.id} is HELD by a ${s.status} hold`);

  // I5
  if (counts && counts.sold_counter !== report.sold) violations.push(`I5 COUNTER: sold_seats=${counts.sold_counter} but ${report.sold} rows are SOLD`);
  const keptMoney = await db.$queryRaw<Array<{ id: bigint; status: string }>>`
    SELECT p.id, b.status::text AS status
      FROM payment p JOIN booking b ON b.id = p.booking_id
     WHERE b.schedule_id = ${scheduleId} AND p.status = 'CAPTURED'
       AND b.status NOT IN ('CONFIRMED', 'CANCELLED', 'REFUNDED')
       AND NOT EXISTS (SELECT 1 FROM refund r WHERE r.payment_id = p.id)`;
  for (const k of keptMoney) violations.push(`I5 MONEY: captured payment ${k.id} on a ${k.status} booking has no refund`);

  return { ...report, violations };
}

export async function assertInvariants(scheduleId: bigint, options: { afterSweep?: boolean } = {}): Promise<InvariantReport> {
  const report = await checkInvariants(scheduleId, options);
  expect(report.violations, `Invariant violations:\n${report.violations.join("\n")}`).toEqual([]);
  return report;
}
