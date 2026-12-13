-- Rentang waktu pelaksanaan hari libur/dispensasi.
-- Baris lama dibiarkan NULL dan diperlakukan sebagai 00.00-23.59
-- Asia/Jakarta pada kolom date (lihat server/src/holidayRange.ts).
ALTER TABLE `holiday` ADD COLUMN `startAt` DATETIME(3) NULL,
    ADD COLUMN `endAt` DATETIME(3) NULL;
