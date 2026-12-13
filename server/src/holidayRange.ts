// Rentang waktu hari libur / dispensasi.
//
// Model lama hanya menyimpan satu tanggal, sehingga shift lintas hari yang
// mulai malam sebelum tanggal dispensasi (mis. masuk Jumat 22.30, pulang
// Sabtu 07.00, sedangkan rombongan berangkat Jumat 13.00) jatuh alpa.
// Model baru menyimpan rentang pelaksanaan startAt..endAt dan menilai
// shift dari jam mulainya:
//   - shift mulai di dalam rentang  -> dispensasi/libur penuh
//   - event mulai di tengah shift   -> dispensasi scan pulang
// Entri lama tanpa startAt/endAt diperlakukan sebagai rentang
// 00.00-23.59 pada tanggalnya, jadi hitungan lama tidak berubah.

export interface HolidayRange {
  start: number; // epoch ms
  end: number; // epoch ms, inklusif
}

export interface ShiftHolidayMatch {
  holiday: any;
  range: HolidayRange;
  /** Jam mulai shift berada di dalam rentang event. */
  startsInRange: boolean;
  /** Event mulai setelah shift berjalan tetapi sebelum shift selesai. */
  startsDuringShift: boolean;
}

const JKT_OFFSET = '+07:00';

export function jakartaDateStr(d: Date): string {
  const j = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`;
}

export function holidayRange(h: any): HolidayRange {
  const startAt = h?.startAt ? new Date(h.startAt).getTime() : NaN;
  const endAt = h?.endAt ? new Date(h.endAt).getTime() : NaN;
  if (Number.isFinite(startAt) && Number.isFinite(endAt) && endAt >= startAt) {
    return { start: startAt, end: endAt };
  }
  // Entri lama: satu tanggal = 00.00-23.59.59.999 Asia/Jakarta.
  const dateStr = jakartaDateStr(new Date(h.date));
  const start = Date.parse(`${dateStr}T00:00:00${JKT_OFFSET}`);
  return { start, end: start + 24 * 60 * 60 * 1000 - 1 };
}

export function holidayAffects(h: any, role: any, patternId: any): boolean {
  if (h?.isGlobal) return true;
  const roles = String(h?.affectedRoles || '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const patterns = String(h?.affectedPatterns || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return (
    roles.includes(String(role || '').toUpperCase()) ||
    patterns.includes(String(patternId || ''))
  );
}

function parseHM(t: string): { h: number; m: number } {
  const [h, m] = String(t || '00:00').split(/[:.]/).map(Number);
  return { h: h || 0, m: m || 0 };
}

export function shiftWindow(
  dateStr: string,
  jamMasuk: string,
  jamPulang: string,
): { start: number; end: number; overnight: boolean } {
  const masuk = parseHM(jamMasuk);
  const pulang = parseHM(jamPulang);
  const start = Date.parse(
    `${dateStr}T${String(masuk.h).padStart(2, '0')}:${String(masuk.m).padStart(2, '0')}:00${JKT_OFFSET}`,
  );
  let end = Date.parse(
    `${dateStr}T${String(pulang.h).padStart(2, '0')}:${String(pulang.m).padStart(2, '0')}:00${JKT_OFFSET}`,
  );
  const overnight = end <= start;
  if (overnight) end += 24 * 60 * 60 * 1000;
  return { start, end, overnight };
}

/**
 * Cari event yang mengenai shift pada tanggal (tanggal mulai shift) ini.
 * Mengembalikan null bila tidak ada event yang relevan untuk pegawai ini.
 */
export function findShiftHoliday(
  hList: any[],
  role: any,
  patternId: any,
  dateStr: string,
  tt: any,
): ShiftHolidayMatch | null {
  if (!tt?.jamMasuk || !tt?.jamPulang) return null;
  const shift = shiftWindow(dateStr, tt.jamMasuk, tt.jamPulang);
  let during: ShiftHolidayMatch | null = null;

  for (const h of hList || []) {
    if (!holidayAffects(h, role, patternId)) continue;
    const range = holidayRange(h);
    if (shift.start >= range.start && shift.start <= range.end) {
      return { holiday: h, range, startsInRange: true, startsDuringShift: false };
    }
    if (range.start > shift.start && range.start < shift.end && !during) {
      during = { holiday: h, range, startsInRange: false, startsDuringShift: true };
    }
  }
  return during;
}
