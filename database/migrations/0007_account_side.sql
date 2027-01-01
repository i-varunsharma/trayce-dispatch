-- account=1 marks a person with a login, and every order between such people.
-- Evaluation actors stay 0. Dispatch and every read keep the two sides apart.
ALTER TABLE actors ADD COLUMN account INTEGER NOT NULL DEFAULT 0 CHECK(account IN (0,1));
UPDATE actors SET account=1 WHERE id IN (SELECT id FROM accounts);

ALTER TABLE orders ADD COLUMN account INTEGER NOT NULL DEFAULT 0 CHECK(account IN (0,1));
-- An older order may have one of each. It belongs to the person, whose data it holds.
UPDATE orders SET account=1 WHERE customer_id IN (SELECT id FROM accounts)
  OR restaurant_id IN (SELECT id FROM accounts);

-- Dispatch makes a new offer, on the right side, once the old one is withdrawn.
UPDATE offers SET state='CANCELLED' WHERE state='PENDING' AND
  (SELECT account FROM orders WHERE id=order_id)<>(SELECT account FROM actors WHERE id=rider_id);
