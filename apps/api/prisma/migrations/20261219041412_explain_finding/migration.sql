-- AlterTable
ALTER TABLE `Job` MODIFY `type` ENUM('security_review', 'explain_finding') NOT NULL;

-- AlterTable
ALTER TABLE `Run` ADD COLUMN `findingId` CHAR(36) NULL,
    MODIFY `type` ENUM('security_review', 'explain_finding') NOT NULL;

-- CreateTable
CREATE TABLE `FindingExplanation` (
    `id` CHAR(36) NOT NULL,
    `findingId` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `exploitable` ENUM('yes', 'no', 'unsure') NOT NULL,
    `text` MEDIUMTEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `FindingExplanation_runId_key`(`runId`),
    INDEX `FindingExplanation_findingId_id_idx`(`findingId`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Run_findingId_idx` ON `Run`(`findingId`);

-- AddForeignKey
ALTER TABLE `Run` ADD CONSTRAINT `Run_findingId_fkey` FOREIGN KEY (`findingId`) REFERENCES `Finding`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FindingExplanation` ADD CONSTRAINT `FindingExplanation_findingId_fkey` FOREIGN KEY (`findingId`) REFERENCES `Finding`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FindingExplanation` ADD CONSTRAINT `FindingExplanation_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
