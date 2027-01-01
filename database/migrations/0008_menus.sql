-- What each restaurant with a login sells. Prices are in paise, like orders.total.
-- An order keeps its own copy of the name and price, so editing a menu never changes an order.
CREATE TABLE menu_items (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL COLLATE NOCASE,
  price INTEGER NOT NULL CHECK(price BETWEEN 1 AND 1000000000),
  available INTEGER NOT NULL DEFAULT 1 CHECK(available IN (0,1)),
  UNIQUE(restaurant_id,name)
);
