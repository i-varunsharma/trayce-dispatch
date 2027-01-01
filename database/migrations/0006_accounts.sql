-- One row per person who can log in. A customer, restaurant or rider has the same id in actors.
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);
-- One row per open login. Only a hash of the cookie is kept. Logging out deletes the row.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_ms INTEGER NOT NULL
);
CREATE INDEX session_expiry ON sessions(expires_ms);
-- A restaurant's own order list.
CREATE INDEX shop_orders ON orders(restaurant_id,updated_ms);
