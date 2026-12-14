-- Index for the active-admin lock (apps/api/src/users/admin-lock.ts):
--   SELECT id FROM `User` WHERE role = 'admin' AND disabledAt IS NULL ORDER BY id FOR UPDATE
-- Without it InnoDB scans and locks every User row; with it, only the matching index range and
-- the admin rows are locked.
--
-- Backward-compatible: adds a secondary index only (no column or data change), so the code
-- before this migration keeps working against it, and rolling back the app needs no down
-- migration. ALGORITHM=INPLACE, LOCK=NONE builds it online (reads and writes continue); MySQL
-- refuses the statement rather than silently taking a blocking lock if it can't.

-- CreateIndex
ALTER TABLE `User` ADD INDEX `User_role_disabledAt_idx` (`role`, `disabledAt`), ALGORITHM=INPLACE, LOCK=NONE;
