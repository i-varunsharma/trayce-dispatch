-- One location row per actor. Only riders have a capacity.
CREATE TABLE actors (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK(role IN ('customer','restaurant','rider')),
  capacity INTEGER NOT NULL CHECK(capacity BETWEEN 0 AND 10),
  lat REAL NOT NULL, lng REAL NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL,
  seen_ms INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX nearby ON actors(role,lat,seen_ms);
--> statement-breakpoint
-- due_ms is the durable dispatch queue. NULL means there is no outstanding job.
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES actors(id),
  restaurant_id TEXT NOT NULL REFERENCES actors(id),
  idem TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  total INTEGER NOT NULL CHECK(total>0),
  items TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_id TEXT UNIQUE,
  rider_id TEXT REFERENCES actors(id),
  accepted_offer TEXT UNIQUE,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  ready_ms INTEGER, due_ms INTEGER,
  UNIQUE(customer_id,idem),
  CHECK(status IN ('PLACED','CANCELLED') OR payment_id IS NOT NULL),
  CHECK(status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL),
  CHECK(due_ms IS NULL OR (status='READY' AND rider_id IS NULL))
);
--> statement-breakpoint
CREATE INDEX dispatch_jobs ON orders(due_ms) WHERE due_ms IS NOT NULL;
--> statement-breakpoint
CREATE INDEX active_rider ON orders(rider_id,status);
--> statement-breakpoint
CREATE INDEX live_orders ON orders(status,updated_ms);
--> statement-breakpoint
CREATE TABLE offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES actors(id),
  state TEXT NOT NULL CHECK(state IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
  radius_m INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_open ON offers(order_id) WHERE state='PENDING';
--> statement-breakpoint
CREATE UNIQUE INDEX one_winner ON offers(order_id) WHERE state='ACCEPTED';
--> statement-breakpoint
CREATE INDEX reservations ON offers(rider_id,state,expires_ms);
--> statement-breakpoint
CREATE INDEX offer_history ON offers(order_id,rider_id,created_ms);
