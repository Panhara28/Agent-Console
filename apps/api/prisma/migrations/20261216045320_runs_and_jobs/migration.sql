-- Runs, jobs, job events and findings (docs/plans/phase-3.md), and the link from a pull request to
-- the run that opened it.
--
-- Backward-compatible: four new tables and one nullable column, which code from before this
-- migration ignores. Run it before deploying the app that uses it, then re-run the app user's
-- grants. Rolling back the app needs no down migration. Adding the foreign key to PullRequest
-- copies that table and blocks writes to it meanwhile (see docs/deploy-notes.md).

-- AlterTable
ALTER TABLE `PullRequest` ADD COLUMN `runId` CHAR(36) NULL;

-- CreateTable
CREATE TABLE `Run` (
    `id` CHAR(36) NOT NULL,
    `repositoryId` CHAR(36) NOT NULL,
    `startedById` CHAR(36) NOT NULL,
    `type` ENUM('security_review') NOT NULL,
    `status` ENUM('queued', 'running', 'succeeded', 'failed') NOT NULL DEFAULT 'queued',
    `stage` ENUM('plan', 'code', 'test', 'security_review', 'pull_request', 'ci', 'merge', 'staging', 'production') NOT NULL,
    `commitSha` CHAR(40) NULL,
    `costUsd` DECIMAL(10, 4) NOT NULL DEFAULT 0,
    `startedAt` DATETIME(3) NULL,
    `finishedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Run_repositoryId_createdAt_idx`(`repositoryId`, `createdAt`),
    INDEX `Run_startedById_createdAt_idx`(`startedById`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Job` (
    `id` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `type` ENUM('security_review') NOT NULL,
    `status` ENUM('queued', 'running', 'succeeded', 'failed') NOT NULL DEFAULT 'queued',
    `attempt` INTEGER NOT NULL DEFAULT 1,
    `enqueuedAt` DATETIME(3) NULL,
    `leaseId` CHAR(36) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `sourceTokenIssuedAt` DATETIME(3) NULL,
    `lastSeq` INTEGER NOT NULL DEFAULT 0,
    `maxTurns` INTEGER NOT NULL,
    `maxCostUsd` DECIMAL(10, 4) NOT NULL,
    `timeLimitSeconds` INTEGER NOT NULL,
    `turns` INTEGER NOT NULL DEFAULT 0,
    `inputTokens` INTEGER NOT NULL DEFAULT 0,
    `outputTokens` INTEGER NOT NULL DEFAULT 0,
    `costUsd` DECIMAL(10, 4) NOT NULL DEFAULT 0,
    `failureReason` ENUM('source_error', 'sandbox_error', 'agent_error', 'invalid_output', 'turn_limit', 'cost_limit', 'time_limit', 'lease_expired', 'not_started', 'repository_disabled') NULL,
    `rawResult` MEDIUMTEXT NULL,
    `startedAt` DATETIME(3) NULL,
    `finishedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Job_runId_idx`(`runId`),
    INDEX `Job_status_enqueuedAt_idx`(`status`, `enqueuedAt`),
    INDEX `Job_status_leaseExpiresAt_idx`(`status`, `leaseExpiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `JobEvent` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `runId` CHAR(36) NOT NULL,
    `jobId` CHAR(36) NOT NULL,
    `seq` INTEGER NOT NULL,
    `type` ENUM('stage_changed', 'log', 'finding', 'job_finished') NOT NULL,
    `payload` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `JobEvent_runId_id_idx`(`runId`, `id`),
    UNIQUE INDEX `JobEvent_jobId_seq_key`(`jobId`, `seq`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Finding` (
    `id` CHAR(36) NOT NULL,
    `repositoryId` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `jobId` CHAR(36) NOT NULL,
    `severity` ENUM('critical', 'high', 'medium', 'low', 'info') NOT NULL,
    `category` VARCHAR(100) NOT NULL,
    `file` VARCHAR(1024) NOT NULL,
    `line` INTEGER NULL,
    `title` VARCHAR(300) NOT NULL,
    `exploitScenario` TEXT NOT NULL,
    `fix` TEXT NOT NULL,
    `status` ENUM('open', 'fixing', 'fixed', 'ignored') NOT NULL DEFAULT 'open',
    `fingerprint` CHAR(64) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Finding_repositoryId_fingerprint_idx`(`repositoryId`, `fingerprint`),
    INDEX `Finding_jobId_idx`(`jobId`),
    UNIQUE INDEX `Finding_runId_fingerprint_key`(`runId`, `fingerprint`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `PullRequest_runId_idx` ON `PullRequest`(`runId`);

-- AddForeignKey
ALTER TABLE `PullRequest` ADD CONSTRAINT `PullRequest_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Run` ADD CONSTRAINT `Run_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `Repository`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Run` ADD CONSTRAINT `Run_startedById_fkey` FOREIGN KEY (`startedById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Job` ADD CONSTRAINT `Job_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `JobEvent` ADD CONSTRAINT `JobEvent_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `JobEvent` ADD CONSTRAINT `JobEvent_jobId_fkey` FOREIGN KEY (`jobId`) REFERENCES `Job`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Finding` ADD CONSTRAINT `Finding_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `Repository`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Finding` ADD CONSTRAINT `Finding_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Finding` ADD CONSTRAINT `Finding_jobId_fkey` FOREIGN KEY (`jobId`) REFERENCES `Job`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
