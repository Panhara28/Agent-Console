-- Forced password change on first login (docs/plans/forced-password-change.md).
-- Admin-created users get mustChangePassword = true; until they change the admin-chosen
-- password, their sessions may only use GET /auth/me and POST /auth/password.
--
-- Backward-compatible: adds one NOT NULL column with a default, so code from before this
-- migration keeps working against it (every User query selects explicit columns, and its inserts
-- get the default). Run it before deploying the app that reads the column. Rolling back the app
-- needs no down migration. Never drop the column: that would lift the restriction from users
-- who haven't changed their initial password yet.
--
-- ALGORITHM=INSTANT: a metadata-only change on MySQL 8 (no table rebuild; reads and writes
-- continue). MySQL refuses the statement rather than silently rebuilding the table if it can't
-- do it instantly. It still takes a brief exclusive metadata lock (see docs/deploy-notes.md).

-- AlterTable
ALTER TABLE `User` ADD COLUMN `mustChangePassword` BOOLEAN NOT NULL DEFAULT false, ALGORITHM=INSTANT;
