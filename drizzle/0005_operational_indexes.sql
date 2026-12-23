-- Limit in chronological order without sorting or indexing closed history.
CREATE INDEX open_by_update ON orders(updated_ms,id)
  WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP');
-- Only live assignments count against capacity.
DROP INDEX active_rider;
CREATE INDEX active_rider ON orders(rider_id,status)
  WHERE status IN ('READY','PICKED_UP');
