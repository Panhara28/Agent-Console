-- AlterTable
ALTER TABLE `Job` ADD COLUMN `costFinal` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `BudgetLock` (
    `id` INTEGER NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- The one row that starting a review locks (see schema.prisma).
INSERT INTO `BudgetLock` (`id`) VALUES (1);
