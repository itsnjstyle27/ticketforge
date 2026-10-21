-- ============================================================================================
-- HARDENING: the invariants Prisma's schema language cannot express.
--
-- These are the most important lines in the database. Application logic (row locks, ordering,
-- conditional updates) is a performance layer on top of the guarantees below; no application
-- bug, forgotten transaction or future refactor can produce a state these constraints forbid.
-- ============================================================================================

-- --------------------------------------------------------------------------------------------
-- 1. Double-sale impossibility.
--    (schedule_id, seat_id) is already UNIQUE, so there is exactly one inventory row per seat per
--    schedule and a double sale is structurally impossible at the row level. This partial index is
--    largely redundant with that, deliberately: it documents intent and keeps the guarantee if a
--    future refactor ever relaxes the base constraint. It is not the load-bearing one.
-- --------------------------------------------------------------------------------------------
CREATE UNIQUE INDEX uniq_sold_seat_per_schedule
  ON seat_inventory (schedule_id, seat_id)
  WHERE status = 'SOLD';

-- 2. HELD implies a hold and an expiry; nothing else may have either. An inconsistent hold is
--    unrepresentable rather than merely discouraged.
ALTER TABLE seat_inventory ADD CONSTRAINT chk_hold_consistency CHECK (
  (status = 'HELD'  AND hold_id IS NOT NULL AND held_until IS NOT NULL)
  OR
  (status <> 'HELD' AND hold_id IS NULL     AND held_until IS NULL)
);

-- 3. SOLD implies exactly one booking item (booking_item_id is UNIQUE); nothing else may have one.
ALTER TABLE seat_inventory ADD CONSTRAINT chk_sold_consistency CHECK (
  (status = 'SOLD'  AND booking_item_id IS NOT NULL)
  OR
  (status <> 'SOLD' AND booking_item_id IS NULL)
);

-- 4. Money is never negative, payments and refunds are never zero.
ALTER TABLE seat_inventory ADD CONSTRAINT chk_inventory_price  CHECK (price_minor >= 0);
ALTER TABLE ticket_type    ADD CONSTRAINT chk_ticket_type_price CHECK (price_minor >= 0);
ALTER TABLE seat_hold      ADD CONSTRAINT chk_hold_amounts      CHECK (seat_count > 0 AND total_minor >= 0);
ALTER TABLE booking        ADD CONSTRAINT chk_booking_total     CHECK (total_minor >= 0);
ALTER TABLE booking_item   ADD CONSTRAINT chk_booking_item_price CHECK (price_minor >= 0);
ALTER TABLE payment        ADD CONSTRAINT chk_payment_amount    CHECK (amount_minor > 0);
ALTER TABLE refund         ADD CONSTRAINT chk_refund_amount     CHECK (amount_minor > 0);

-- 5. Counters and schedule sanity.
ALTER TABLE event_schedule ADD CONSTRAINT chk_sold_lte_total
  CHECK (sold_seats >= 0 AND sold_seats <= total_seats);
ALTER TABLE event_schedule ADD CONSTRAINT chk_schedule_times
  CHECK (ends_at > starts_at AND sales_open_at < starts_at);

-- --------------------------------------------------------------------------------------------
-- HOT PATH INDEXES
-- --------------------------------------------------------------------------------------------

-- (The seat-map read index, (schedule_id, id), is declared in schema.prisma. A covering
-- INCLUDE (status, held_until, version) variant would allow index-only scans, but Prisma cannot
-- express INCLUDE and would flag it as drift forever; the status string is cached for 3 s and a
-- schedule's rows are physically contiguous, so the plain index is the better trade.)

-- The sweeper: expired holds. Partial, so it contains only HELD rows: a handful out of millions,
-- and the sweeper runs every few seconds forever.
CREATE INDEX idx_expired_holds
  ON seat_inventory (held_until)
  WHERE status = 'HELD';

-- Best-available scan: only available rows.
CREATE INDEX idx_available_seats
  ON seat_inventory (schedule_id, seat_id)
  WHERE status = 'AVAILABLE';

-- The outbox dispatcher: pending events in delivery order.
CREATE INDEX idx_outbox_pending
  ON outbox_event (available_at, id)
  WHERE processed_at IS NULL AND dead_lettered_at IS NULL;

-- Per-user active hold limit, and the reconciler's stuck-booking scan.
CREATE INDEX idx_active_holds_by_user
  ON seat_hold (user_id, expires_at)
  WHERE status = 'ACTIVE';

CREATE INDEX idx_expiring_active_holds
  ON seat_hold (expires_at)
  WHERE status = 'ACTIVE';

CREATE INDEX idx_pending_bookings
  ON booking (created_at)
  WHERE status = 'PENDING_PAYMENT';

-- --------------------------------------------------------------------------------------------
-- AUDIT LOG IS APPEND-ONLY
-- An audit log the application can rewrite is a hint, not an audit log. Enforced in the database
-- so a compromised application cannot erase what it did. (TRUNCATE is not covered by row
-- triggers; production roles should not hold TRUNCATE on this table.)
-- --------------------------------------------------------------------------------------------
CREATE FUNCTION audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % rejected', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER trg_audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

-- --------------------------------------------------------------------------------------------
-- OUTBOX WAKE-UP
-- NOTIFY is transactional: it is delivered only if the inserting transaction commits, and repeated
-- identical notifications in one transaction collapse into one. The worker LISTENs and dispatches
-- immediately instead of waiting for its next poll; polling remains as the safety net.
-- --------------------------------------------------------------------------------------------
CREATE FUNCTION outbox_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('tf_outbox', '');
  RETURN NULL;
END
$$;

CREATE TRIGGER trg_outbox_notify
  AFTER INSERT ON outbox_event
  FOR EACH STATEMENT EXECUTE FUNCTION outbox_notify();
