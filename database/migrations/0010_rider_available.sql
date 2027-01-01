-- A rider with a login can go offline by choice. 0 means no new orders, whatever the last ping says.
-- Evaluation riders have no such switch. They stay 1, so only their pings count, as published.
ALTER TABLE actors ADD COLUMN available INTEGER NOT NULL DEFAULT 1 CHECK(available IN (0,1));
