// Uji logika rentang waktu dispensasi (kasus Ziarah 11-12 Des 2026).
// Jalankan: npx tsc src/holidayRange.ts scripts/test-holiday-range.ts --ignoreConfig --module nodenext --target es2022 --types node --outDir /tmp/holiday-test && node /tmp/holiday-test/scripts/test-holiday-range.js
import assert from 'node:assert';
import { findShiftHoliday, holidayRange } from '../src/holidayRange.js';

const ziarah = {
  name: 'Ziarah dan Wisata BP2MS',
  date: new Date('2026-12-12T00:00:00.000Z'),
  startAt: new Date('2026-12-11T13:00:00+07:00'),
  endAt: new Date('2026-12-12T23:58:00+07:00'),
  isGlobal: true,
  type: 'TUGAS_LUAR',
};
const tt = (jamMasuk: string, jamPulang: string) => ({ jamMasuk, jamPulang });

// Lutfi Fuat: shift malam mulai Jumat 22.30 dan Sabtu 22.30, keduanya
// mulai di dalam rentang ziarah -> dispensasi penuh.
assert.equal(findShiftHoliday([ziarah], 'SECURITY', 1, '2026-12-11', tt('22:30', '07:00'))?.startsInRange, true);
assert.equal(findShiftHoliday([ziarah], 'SECURITY', 1, '2026-12-12', tt('22:30', '07:00'))?.startsInRange, true);
// Hamidun: Jumat 14.30 mulai sesudah berangkat 13.00 -> dispensasi.
assert.equal(findShiftHoliday([ziarah], 'SECURITY', 1, '2026-12-11', tt('14:30', '23:00'))?.startsInRange, true);
// Mugiono: Jumat 19.00 lintas hari -> dispensasi.
assert.equal(findShiftHoliday([ziarah], 'STAFF', 1, '2026-12-11', tt('19:00', '08:00'))?.startsInRange, true);
// Djuwarno: Jumat 07.00-15.00, event mulai 13.00 di tengah shift ->
// bukan dispensasi penuh, hanya dispensasi scan pulang.
const djuwarno = findShiftHoliday([ziarah], 'SECURITY', 1, '2026-12-11', tt('07:00', '15:00'));
assert.equal(djuwarno?.startsInRange, false);
assert.equal(djuwarno?.startsDuringShift, true);
// Guru Jumat pagi pulang sebelum berangkat -> tidak terkena event.
assert.equal(findShiftHoliday([ziarah], 'GURU', 1, '2026-12-11', tt('06:30', '13:00')), null);
// Guru Sabtu pagi -> dispensasi.
assert.equal(findShiftHoliday([ziarah], 'GURU', 1, '2026-12-12', tt('06:30', '13:00'))?.startsInRange, true);
// Minggu malam sesudah rombongan pulang -> normal lagi.
assert.equal(findShiftHoliday([ziarah], 'SECURITY', 1, '2026-12-13', tt('22:30', '07:00')), null);

// Entri lama tanpa rentang: 00.00-23.59 pada tanggalnya.
const legacy = { name: 'Libur lama', date: new Date('2026-12-25T00:00:00.000Z'), isGlobal: true, type: 'LIBUR' };
const range = holidayRange(legacy);
assert.equal(new Date(range.start).toISOString(), '2026-12-24T17:00:00.000Z');
assert.equal(findShiftHoliday([legacy], 'GURU', 1, '2026-12-25', tt('06:30', '13:00'))?.startsInRange, true);
assert.equal(findShiftHoliday([legacy], 'GURU', 1, '2026-12-24', tt('06:30', '13:00')), null);
// Shift malam mulai 24 Des, libur mulai 25 Des 00.00 di tengah shift ->
// dispensasi scan pulang (perilaku lama dipertahankan).
assert.equal(findShiftHoliday([legacy], 'SECURITY', 1, '2026-12-24', tt('22:30', '07:00'))?.startsDuringShift, true);

// Sasaran khusus role tetap dihormati.
const khusus = { ...ziarah, isGlobal: false, affectedRoles: 'KEAMANAN', affectedPatterns: '' };
assert.equal(findShiftHoliday([khusus], 'GURU', 1, '2026-12-12', tt('06:30', '13:00')), null);
assert.equal(findShiftHoliday([khusus], 'KEAMANAN', 1, '2026-12-12', tt('06:30', '13:00'))?.startsInRange, true);

console.log('SEMUA TES RENTANG DISPENSASI LULUS');
