-- Idempotency-Key for endpoints that start jobs (docs/plans/phase-3.md).
--
-- Backward-compatible: one new table, which code from before this migration ignores. Run it
-- before deploying the app that uses it, then re-run the app user's grants (docs/deploy-notes.md).
-- Rolling back the app needs no down migration.

-- CreateTable
CREATE TABLE `IdempotencyKey` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `method` VARCHAR(8) NOT NULL,
    `route` VARCHAR(191) NOT NULL,
    `key` CHAR(36) NOT NULL,
    `requestHash` CHAR(64) NOT NULL,
    `responseStatus` INTEGER NOT NULL,
    `responseBody` JSON NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `IdempotencyKey_expiresAt_idx`(`expiresAt`),
    UNIQUE INDEX `IdempotencyKey_userId_method_route_key_key`(`userId`, `method`, `route`, `key`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
