-- Run after every load test. A load test that hits its throughput target while double-selling is a
-- failed load test: you were fast at being wrong.
--   psql "$DATABASE_URL" -v schedule=1 -f load/check.sql

-- 1. No seat sold twice (must return zero rows).
SELECT seat_id, COUNT(*) AS times_sold
  FROM seat_inventory
 WHERE schedule_id = :schedule AND status = 'SOLD'
 GROUP BY seat_id HAVING COUNT(*) > 1;

-- 2. No seat held by two holds, and no incoherent hold state (must return zero rows).
SELECT id FROM seat_inventory
 WHERE schedule_id = :schedule
   AND ((status = 'HELD' AND (hold_id IS NULL OR held_until IS NULL))
     OR (status <> 'HELD' AND (hold_id IS NOT NULL OR held_until IS NOT NULL)));

-- 3. Conservation: the parts add up to the whole.
SELECT COUNT(*) AS total,
       COUNT(*) FILTER (WHERE status = 'AVAILABLE') AS available,
       COUNT(*) FILTER (WHERE status = 'HELD') AS held,
       COUNT(*) FILTER (WHERE status = 'SOLD') AS sold,
       COUNT(*) FILTER (WHERE status = 'BLOCKED') AS blocked
  FROM seat_inventory WHERE schedule_id = :schedule;

-- 4. Where the time went: lock waits vs idle-in-transaction vs pool starvation.
SELECT state, wait_event_type, wait_event, COUNT(*)
  FROM pg_stat_activity WHERE datname = current_database()
 GROUP BY 1, 2, 3 ORDER BY 4 DESC;
