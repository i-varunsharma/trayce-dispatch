-- When the restaurant or an admin last restarted the search for a rider, and how often.
-- Only orders between people with a login can use this, so evaluation orders keep NULL and 0.
ALTER TABLE orders ADD COLUMN search_started_ms INTEGER;
ALTER TABLE orders ADD COLUMN search_retries INTEGER NOT NULL DEFAULT 0 CHECK(search_retries BETWEEN 0 AND 3);
