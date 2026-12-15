-- The timeline author is the sender's display name (the sync server checks it), so two people must not share one.
-- Fails on a database that already has duplicates: rename them first.
CREATE UNIQUE INDEX users_display_name_unique ON users (lower(display_name));
