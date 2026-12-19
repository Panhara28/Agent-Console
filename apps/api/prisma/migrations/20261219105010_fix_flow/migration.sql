-- AlterTable
ALTER TABLE `Job` MODIFY `type` ENUM('security_review', 'explain_finding', 'plan_fix', 'implement_fix') NOT NULL,
    MODIFY `failureReason` ENUM('source_error', 'sandbox_error', 'agent_error', 'invalid_output', 'turn_limit', 'cost_limit', 'time_limit', 'lease_expired', 'not_started', 'repository_disabled', 'user_disabled', 'user_role_lost', 'publish_failed') NULL;

-- AlterTable
ALTER TABLE `Run` MODIFY `type` ENUM('security_review', 'explain_finding', 'plan_fix', 'implement_fix') NOT NULL;

-- CreateTable
CREATE TABLE `FixPlan` (
    `id` CHAR(36) NOT NULL,
    `findingId` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `summary` VARCHAR(500) NOT NULL,
    `text` MEDIUMTEXT NOT NULL,
    `files` JSON NOT NULL,
    `status` ENUM('awaiting_approval', 'approved', 'rejected', 'expired') NOT NULL DEFAULT 'awaiting_approval',
    `implementRunId` CHAR(36) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `FixPlan_runId_key`(`runId`),
    UNIQUE INDEX `FixPlan_implementRunId_key`(`implementRunId`),
    INDEX `FixPlan_findingId_id_idx`(`findingId`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Approval` (
    `id` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `stage` ENUM('plan', 'code', 'test', 'security_review', 'pull_request', 'ci', 'merge', 'staging', 'production') NOT NULL,
    `decision` ENUM('approved', 'rejected') NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `comment` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `Approval_userId_idx`(`userId`),
    UNIQUE INDEX `Approval_runId_stage_key`(`runId`, `stage`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FixChange` (
    `id` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `jobId` CHAR(36) NOT NULL,
    `baseSha` CHAR(40) NOT NULL,
    `branch` VARCHAR(255) NOT NULL,
    `summary` VARCHAR(2000) NOT NULL,
    `files` JSON NOT NULL,
    `content` MEDIUMTEXT NULL,
    `commitSha` CHAR(40) NULL,
    `pullRequestNumber` INTEGER NULL,
    `publishError` ENUM('branch_exists', 'github_refused', 'not_approved', 'draft_unsupported') NULL,
    `publishedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `FixChange_runId_key`(`runId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `FixPlan` ADD CONSTRAINT `FixPlan_findingId_fkey` FOREIGN KEY (`findingId`) REFERENCES `Finding`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FixPlan` ADD CONSTRAINT `FixPlan_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FixPlan` ADD CONSTRAINT `FixPlan_implementRunId_fkey` FOREIGN KEY (`implementRunId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Approval` ADD CONSTRAINT `Approval_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Approval` ADD CONSTRAINT `Approval_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FixChange` ADD CONSTRAINT `FixChange_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
