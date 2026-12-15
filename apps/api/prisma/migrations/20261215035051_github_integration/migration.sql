-- GitHub App integration (docs/plans/phase-2.md): connected repositories, pull requests, CI
-- results, deployments, and webhook replay protection.
--
-- Backward-compatible: only creates new tables; no existing table is read, changed or locked. Run
-- it before deploying the app that uses them, then re-run the app user's grants (db:grants), or
-- every webhook fails with "command denied". Rolling back the app needs no down migration.

-- CreateTable
CREATE TABLE `Repository` (
    `id` CHAR(36) NOT NULL,
    `githubRepoId` BIGINT NOT NULL,
    `installationId` BIGINT NOT NULL,
    `owner` VARCHAR(100) NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `defaultBranch` VARCHAR(255) NOT NULL,
    `disabledAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Repository_githubRepoId_key`(`githubRepoId`),
    INDEX `Repository_owner_name_idx`(`owner`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PullRequest` (
    `id` CHAR(36) NOT NULL,
    `repositoryId` CHAR(36) NOT NULL,
    `number` INTEGER NOT NULL,
    `title` VARCHAR(512) NOT NULL,
    `state` ENUM('open', 'closed', 'merged') NOT NULL,
    `draft` BOOLEAN NOT NULL,
    `headRef` VARCHAR(255) NOT NULL,
    `headSha` VARCHAR(64) NOT NULL,
    `headRepoGithubId` BIGINT NULL,
    `baseRef` VARCHAR(255) NOT NULL,
    `githubUpdatedAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `PullRequest_repositoryId_headSha_idx`(`repositoryId`, `headSha`),
    UNIQUE INDEX `PullRequest_repositoryId_number_key`(`repositoryId`, `number`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CiCheck` (
    `id` CHAR(36) NOT NULL,
    `repositoryId` CHAR(36) NOT NULL,
    `source` ENUM('workflow_run', 'check_suite') NOT NULL,
    `externalId` BIGINT NOT NULL,
    `producerId` BIGINT NOT NULL,
    `event` VARCHAR(64) NULL,
    `name` VARCHAR(255) NOT NULL,
    `headSha` VARCHAR(64) NOT NULL,
    `status` VARCHAR(32) NOT NULL,
    `conclusion` VARCHAR(32) NULL,
    `runAttempt` INTEGER NOT NULL DEFAULT 1,
    `githubUpdatedAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `CiCheck_repositoryId_headSha_idx`(`repositoryId`, `headSha`),
    UNIQUE INDEX `CiCheck_repositoryId_source_externalId_key`(`repositoryId`, `source`, `externalId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Deployment` (
    `id` CHAR(36) NOT NULL,
    `repositoryId` CHAR(36) NOT NULL,
    `githubDeploymentId` BIGINT NOT NULL,
    `environment` VARCHAR(255) NOT NULL,
    `ref` VARCHAR(255) NOT NULL,
    `sha` VARCHAR(64) NOT NULL,
    `state` VARCHAR(32) NOT NULL,
    `latestStatusId` BIGINT NOT NULL,
    `statusAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Deployment_repositoryId_githubDeploymentId_key`(`repositoryId`, `githubDeploymentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WebhookDelivery` (
    `id` CHAR(36) NOT NULL,
    `deliveryId` CHAR(36) NOT NULL,
    `bodySha256` CHAR(64) NOT NULL,
    `event` VARCHAR(64) NOT NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `WebhookDelivery_deliveryId_key`(`deliveryId`),
    UNIQUE INDEX `WebhookDelivery_bodySha256_key`(`bodySha256`),
    INDEX `WebhookDelivery_receivedAt_idx`(`receivedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `PullRequest` ADD CONSTRAINT `PullRequest_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `Repository`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CiCheck` ADD CONSTRAINT `CiCheck_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `Repository`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Deployment` ADD CONSTRAINT `Deployment_repositoryId_fkey` FOREIGN KEY (`repositoryId`) REFERENCES `Repository`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
