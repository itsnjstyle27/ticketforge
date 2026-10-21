import type { Prisma, Tx } from "../../infra/db.js";

export interface AuditEntry {
  actorId: bigint | null;
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  ipAddress?: string;
}

/**
 * Record an administrative action INSIDE the transaction that performs it. An audit log that can be
 * missing entries for actions that succeeded is not an audit log. Rows are append-only at the
 * database level (trigger), so a compromised application cannot rewrite history.
 *
 * Audited: anything that moves money or inventory, the plausible vectors for insider abuse.
 */
export async function audit(tx: Tx, entry: AuditEntry): Promise<void> {
  await tx.auditLog.create({
    data: {
      actorId: entry.actorId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      before: entry.before === undefined ? undefined : (JSON.parse(JSON.stringify(entry.before)) as Prisma.InputJsonValue),
      after: entry.after === undefined ? undefined : (JSON.parse(JSON.stringify(entry.after)) as Prisma.InputJsonValue),
      ipAddress: entry.ipAddress,
    },
  });
}
