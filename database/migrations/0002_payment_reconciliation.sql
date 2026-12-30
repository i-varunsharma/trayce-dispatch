-- Keep the unique provider receipt on orders for both normal and late payments.
ALTER TABLE orders ADD COLUMN late_payment_ms INTEGER
  CHECK(late_payment_ms IS NULL OR (status='CANCELLED' AND payment_id IS NOT NULL));

-- The second event (payment or cancellation) makes the order visible for review.
-- Existing paid cancellations predate late payment support.
CREATE VIEW payment_reconciliation AS
  SELECT id AS order_id, payment_id, total AS amount_minor,
    coalesce(late_payment_ms,updated_ms) AS recorded_ms,
    CASE WHEN late_payment_ms IS NULL THEN 'CANCELLED_AFTER_PAYMENT'
         ELSE 'LATE_PAYMENT' END AS reason
  FROM orders WHERE status='CANCELLED' AND payment_id IS NOT NULL;
