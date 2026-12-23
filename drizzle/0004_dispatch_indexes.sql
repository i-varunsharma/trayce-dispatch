-- Keep unassigned retries and completed deliveries out of the recovery scan.
CREATE INDEX ready_assignments ON orders(rider_id,id,accepted_offer)
  WHERE status='READY' AND rider_id IS NOT NULL;

-- Include the tie breaker so LIMIT can stop even in a burst with identical due times.
DROP INDEX dispatch_jobs;
CREATE INDEX dispatch_jobs ON orders(due_ms,id) WHERE due_ms IS NOT NULL;
