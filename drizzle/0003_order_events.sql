-- Only future writes produce events. No timestamp is inferred from a legacy update.
ALTER TABLE orders ADD COLUMN pickup_estimate_seconds INTEGER
  CHECK(pickup_estimate_seconds IS NULL OR pickup_estimate_seconds>=0);

CREATE TABLE order_events (
  id INTEGER PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  event_type TEXT NOT NULL CHECK(event_type IN (
    'ORDER_PLACED','PAYMENT_CONFIRMED','RESTAURANT_ACCEPTED','FOOD_READY',
    'OFFER_CREATED','OFFER_EXPIRED','OFFER_CANCELLED','RIDER_ASSIGNED',
    'RIDER_ASSIGNMENT_REVOKED','ORDER_PICKED_UP','ORDER_DELIVERED','ORDER_CANCELLED'
  )),
  occurred_ms INTEGER NOT NULL,
  rider_id TEXT REFERENCES actors(id),
  offer_id TEXT REFERENCES offers(id)
);

-- id breaks ties when two transitions share a millisecond.
CREATE INDEX order_timeline ON order_events(order_id,occurred_ms,id);
CREATE INDEX latest_order_event ON order_events(order_id,event_type,id DESC);
CREATE UNIQUE INDEX once_per_order ON order_events(order_id,event_type)
  WHERE event_type IN ('ORDER_PLACED','PAYMENT_CONFIRMED','RESTAURANT_ACCEPTED',
    'FOOD_READY','ORDER_PICKED_UP','ORDER_DELIVERED','ORDER_CANCELLED');
CREATE UNIQUE INDEX once_per_offer ON order_events(offer_id,event_type)
  WHERE offer_id IS NOT NULL;

-- AFTER triggers participate in the originating statement and its transaction.
CREATE TRIGGER history_placed AFTER INSERT ON orders
BEGIN
  INSERT INTO order_events(order_id,event_type,occurred_ms)
    VALUES(NEW.id,'ORDER_PLACED',NEW.created_ms);
END;

CREATE TRIGGER history_payment AFTER UPDATE OF payment_id ON orders
WHEN OLD.payment_id IS NULL AND NEW.payment_id IS NOT NULL
BEGIN
  INSERT INTO order_events(order_id,event_type,occurred_ms)
    VALUES(NEW.id,'PAYMENT_CONFIRMED',NEW.updated_ms);
END;

CREATE TRIGGER history_status AFTER UPDATE OF status ON orders
WHEN OLD.status<>NEW.status
BEGIN
  INSERT INTO order_events(order_id,event_type,occurred_ms,rider_id,offer_id)
    VALUES(NEW.id,CASE NEW.status
      WHEN 'ACCEPTED' THEN 'RESTAURANT_ACCEPTED'
      WHEN 'READY' THEN 'FOOD_READY'
      WHEN 'PICKED_UP' THEN 'ORDER_PICKED_UP'
      WHEN 'DELIVERED' THEN 'ORDER_DELIVERED'
      WHEN 'CANCELLED' THEN 'ORDER_CANCELLED'
    END,NEW.updated_ms,NEW.rider_id,NEW.accepted_offer);
END;

CREATE TRIGGER history_offer AFTER INSERT ON offers
BEGIN
  INSERT INTO order_events(order_id,event_type,occurred_ms,rider_id,offer_id)
    VALUES(NEW.order_id,'OFFER_CREATED',NEW.created_ms,NEW.rider_id,NEW.id);
END;

CREATE TRIGGER history_pending_closed AFTER UPDATE OF state ON offers
WHEN OLD.state='PENDING' AND NEW.state IN ('EXPIRED','CANCELLED')
BEGIN
  INSERT INTO order_events(order_id,event_type,occurred_ms,rider_id,offer_id)
    VALUES(NEW.order_id,CASE NEW.state WHEN 'EXPIRED' THEN 'OFFER_EXPIRED' ELSE 'OFFER_CANCELLED' END,
      CAST(unixepoch('subsec')*1000 AS INTEGER),NEW.rider_id,NEW.id);
END;

CREATE TRIGGER history_assignment AFTER UPDATE OF accepted_offer ON orders
WHEN OLD.accepted_offer IS NOT NEW.accepted_offer
BEGIN
  INSERT INTO order_events(order_id,event_type,occurred_ms,rider_id,offer_id)
    SELECT OLD.id,'RIDER_ASSIGNMENT_REVOKED',NEW.updated_ms,OLD.rider_id,OLD.accepted_offer
      WHERE OLD.accepted_offer IS NOT NULL;
  INSERT INTO order_events(order_id,event_type,occurred_ms,rider_id,offer_id)
    SELECT NEW.id,'RIDER_ASSIGNED',NEW.updated_ms,NEW.rider_id,NEW.accepted_offer
      WHERE NEW.accepted_offer IS NOT NULL;
END;
