-- Make supplier phone and address optional (allow NULL)
-- Matches prisma schema: phone String?, address String?
-- Run once on the production/online MySQL database.
-- Compatible with MySQL 5.7+
-- If columns are already nullable, statements may fail (safe to ignore).

ALTER TABLE `supplier` MODIFY COLUMN `phone` VARCHAR(191) NULL;
ALTER TABLE `supplier` MODIFY COLUMN `address` VARCHAR(191) NULL;
