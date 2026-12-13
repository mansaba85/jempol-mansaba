import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createFixedWindowLimiter, createKeyedLimiter, type LimitCheck } from './rateLimit.js';
import { findShiftHoliday, holidayAffects, holidayRange, jakartaDateStr } from './holidayRange.js';
import ZKLib from 'node-zklib';
import { PrismaClient } from '@prisma/client';
import { format, endOfMonth, parse } from 'date-fns';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import jwt from 'jsonwebtoken';

const upload = multer({ dest: 'uploads/' });
const prisma = new PrismaClient();
const port = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET belum diisi di environment. Server berhenti.');
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.use(helmet({ frameguard: { action: 'deny' } }));
app.use(cors({
  origin: ['https://jariku.manubanyuputih.id', 'http://localhost:5173', 'http://127.0.0.1:5173'],
}));
app.use(express.json({ limit: '50mb' }));
app.use((req, res, next) => {
  const ct = req.headers['content-type'] || '';
  if (ct.includes('multipart/form-data')) {
    return next();
  }
  express.text({ limit: '50mb', type: ['text/*', 'application/octet-stream', 'plain/text', '*/*'] })(req, res, next);
});

// Pending commands queue for ADMS Push devices
const pendingPushCmds = new Map<string, string>();

// Helper function to extract JSON from binary-wrapped payload (FK Web Protocol)
function extractJsonFromPayload(str: string): any {
  const start = str.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (escaped) { escaped = false; continue; }
    if (inString) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(str.substring(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

// --- ADMS / FINGERSPOT PUSH SERVER RECEIVER ---
const handleAdmsPush = async (req: any, res: any) => {
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').replace('::ffff:', '');
  const sn = req.headers['dev_id'] || req.headers['sn'] || req.query.SN || req.query.sn || req.query.SerialNumber || 'UNKNOWN';
  const urlPath = req.path || req.url || '';
  const requestCode = req.headers['request_code'] || req.headers['cmd_id'] || '';
  const transId = req.headers['trans_id'] || null;
  
  let rawBody = '';
  if ((req as any).rawBody && typeof (req as any).rawBody === 'string') {
    rawBody = (req as any).rawBody;
  } else if (typeof req.body === 'string') {
    rawBody = req.body;
  } else if (Buffer.isBuffer(req.body)) {
    rawBody = (req.body as Buffer).toString('utf-8');
  } else if (req.body && typeof req.body === 'object') {
    const keys = Object.keys(req.body);
    const values = Object.values(req.body).filter(v => typeof v === 'string');
    rawBody = [...keys, ...values, JSON.stringify(req.body)].join('\n');
  }

  try {
    fs.appendFileSync(path.join(__dirname, '../scratch/adms_incoming.log'), `[${new Date().toISOString()}] IP:${clientIp} URL:${urlPath} METHOD:${req.method} REQ_CODE:${requestCode} TRANS:${transId}\nBODY:\n${rawBody.substring(0, 500)}\n----------------------------------------\n`);
  } catch (e) {}

  console.log(`\n==========================================`);
  console.log(`📡 [ADMS PUSH RECEIVED] Method: ${req.method} | IP: ${clientIp} | SN: ${sn} | ReqCode: ${requestCode || '-'}`);
  
  // Update lastSync for matching device
  try {
    await prisma.device.updateMany({
      where: {
        OR: [
          { ipAddress: clientIp },
          { ipAddress: { contains: '192.168.8.201' } },
          { port: 3001 },
          { port: 8085 },
          { name: { contains: 'FINGERSPOT' } },
          { name: { contains: 'REVO' } }
        ]
      },
      data: { lastSync: new Date() }
    });
  } catch (e) {}

  // Check if there is a pending command for this device/IP
  let pendingCmd: string | null = null;
  if (pendingPushCmds.has(clientIp) || pendingPushCmds.has('192.168.8.201')) {
    pendingCmd = pendingPushCmds.get(clientIp) || pendingPushCmds.get('192.168.8.201') || null;
    pendingPushCmds.delete(clientIp);
    pendingPushCmds.delete('192.168.8.201');
    console.log(`   🚀 [ADMS PENDING CMD SENT TO MACHINE]: ${pendingCmd}`);
  }

  let count = 0;
  let isFkProtocol = Boolean(requestCode || rawBody.includes('FKData') || rawBody.includes('user_id') || rawBody.includes('fk_bin'));

  if (rawBody && rawBody.trim().length > 0 && rawBody !== '{}') {
    // 1. Dukungan Format JSON (FKDataHS103 / Realtime GLog / FK Web Protocol)
    try {
      const jsonPayload = extractJsonFromPayload(rawBody) || extractJsonFromPayload(rawBody.replace(/^[^{\[]+/, ''));
      if (jsonPayload) {
        const records = Array.isArray(jsonPayload) ? jsonPayload : [jsonPayload];
        
        for (const item of records) {
          const userIdStr = item.user_id || item.user_id_str || item.pin || item.enrollid;
          const ioTimeStr = item.io_time || item.time || item.record_time;

          if (userIdStr && ioTimeStr) {
            const pinStr = String(userIdStr).trim();
            let parsedDate: Date | null = null;

            if (/^\d{14}$/.test(ioTimeStr)) {
              const y = ioTimeStr.substring(0, 4);
              const m = ioTimeStr.substring(4, 6);
              const d = ioTimeStr.substring(6, 8);
              const hh = ioTimeStr.substring(8, 10);
              const mm = ioTimeStr.substring(10, 12);
              const ss = ioTimeStr.substring(12, 14);
              parsedDate = new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss}+07:00`);
            } else {
              const cleanTimeStr = ioTimeStr.includes('T') ? ioTimeStr : ioTimeStr.replace(' ', 'T');
              parsedDate = new Date(cleanTimeStr.includes('+') ? cleanTimeStr : `${cleanTimeStr}+07:00`);
            }

            if (parsedDate && !isNaN(parsedDate.getTime())) {
              const numericId = parseInt(pinStr);
              const strippedId = parseInt(pinStr.replace(/^0+/, ''));

              let emp = await prisma.employee.findFirst({
                where: {
                  OR: [
                    { id: isNaN(numericId) ? -1 : numericId },
                    { id: isNaN(strippedId) ? -1 : strippedId },
                    { fingerId: pinStr },
                    { nip: pinStr },
                    { cardNo: pinStr }
                  ]
                }
              });

              if (emp) {
                const matchingDevice = await prisma.device.findFirst({
                  where: {
                    OR: [
                      { ipAddress: clientIp },
                      { ipAddress: { contains: '192.168.8.201' } },
                      { port: 3001 },
                      { port: 8085 },
                      { name: { contains: 'FINGERSPOT' } },
                      { name: { contains: 'REVO' } }
                    ]
                  }
                });
                const defaultActiveDevice = await prisma.device.findFirst({ where: { isActive: true } });
                const pushDeviceId = matchingDevice ? matchingDevice.id : (defaultActiveDevice ? defaultActiveDevice.id : 1);
                
                // Determine Check-in vs Check-out based on local hour
                const localHour = (parsedDate.getUTCHours() + 7) % 24;
                const checkType = localHour < 12 ? 'CHECK IN' : 'CHECK OUT';

                await prisma.attendance.upsert({
                  where: { employeeId_timestamp: { employeeId: emp.id, timestamp: parsedDate } },
                  update: { isManual: false, deviceId: pushDeviceId, type: checkType },
                  create: { employeeId: emp.id, timestamp: parsedDate, type: checkType, isManual: false, deviceId: pushDeviceId }
                });
                count++;
                console.log(`   ✅ [FINGERSPOT JSON LOG SAVED] ${emp.name} (${emp.id}) -> ${parsedDate.toLocaleString('id-ID')} | Type: ${checkType} | DeviceID: ${pushDeviceId}`);
              } else {
                console.log(`   ⚠️ [FINGERSPOT JSON] Pegawai ID '${pinStr}' tidak ditemukan.`);
              }
            }
          }
        }
      }
    } catch (jsonErr) {}

    // 2. Format Teks Standar ATTLOG (Tab-separated)
    const lines = rawBody.split(/\r?\n/).filter((l: string) => l.trim().length > 0);
    for (const line of lines) {
      const cleanLine = line.replace(/^["']|["']$/g, '').trim();
      const parts = cleanLine.split(/[\t,]+/);
      if (parts.length >= 2) {
        const pinStr = parts[0].trim().replace(/[^\w-]/g, '');
        let timeStr = parts[1].trim();

        if (!timeStr.includes(':') && parts[2] && parts[2].includes(':')) {
          timeStr = `${parts[1]} ${parts[2]}`;
        }

        const isNumericPin = /^\d+$/.test(pinStr);
        const hasValidDate = /\d{2,4}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}\d{2}\d{2}/.test(timeStr);

        if (isNumericPin && hasValidDate) {
          const numericId = parseInt(pinStr);
          const strippedId = parseInt(pinStr.replace(/^0+/, ''));

          let emp = await prisma.employee.findFirst({
            where: {
              OR: [
                { id: isNaN(numericId) ? -1 : numericId },
                { id: isNaN(strippedId) ? -1 : strippedId },
                { fingerId: pinStr },
                { nip: pinStr },
                { cardNo: pinStr }
              ]
            }
          });

          if (emp) {
            try {
              const cleanTimeStr = timeStr.includes('T') ? timeStr : timeStr.replace(' ', 'T');
              const timestamp = new Date(cleanTimeStr.includes('+') ? cleanTimeStr : `${cleanTimeStr}+07:00`);
              
              if (!isNaN(timestamp.getTime())) {
                const statusState = parts[2] || '0';
                const checkType = (statusState === '1' || statusState.toLowerCase() === 'out') ? 'CHECK OUT' : 'CHECK IN';

                const matchingDevice = await prisma.device.findFirst({
                  where: {
                    OR: [
                      { ipAddress: clientIp },
                      { ipAddress: { contains: '192.168.8.201' } },
                      { port: 3001 },
                      { port: 8085 },
                      { name: { contains: 'FINGERSPOT' } },
                      { name: { contains: 'REVO' } }
                    ]
                  }
                });
                const defaultActiveDevice = await prisma.device.findFirst({ where: { isActive: true } });
                const pushDeviceId = matchingDevice ? matchingDevice.id : (defaultActiveDevice ? defaultActiveDevice.id : 1);

                await prisma.attendance.upsert({
                  where: { employeeId_timestamp: { employeeId: emp.id, timestamp } },
                  update: { isManual: false, type: checkType, deviceId: pushDeviceId },
                  create: { employeeId: emp.id, timestamp, type: checkType, isManual: false, deviceId: pushDeviceId }
                });
                count++;
                console.log(`   ✅ [ADMS LOG SAVED] ${emp.name} (${emp.id}) -> ${timestamp.toLocaleString('id-ID')} | DeviceID: ${pushDeviceId}`);
              }
            } catch (err) {
              console.error("   ❌ [ADMS Line Error]", err);
            }
          }
        }
      }
    }
  }

  // 3. Respon untuk FK Web Protocol / Fingerspot Revo (Header response_code: OK, Empty Body)
  if (isFkProtocol || req.method === 'POST') {
    const ackHeaders: any = {
      'Content-Type': 'application/octet-stream',
      'response_code': 'OK',
      'Connection': 'close',
      'Content-Length': '0'
    };
    if (transId) ackHeaders['trans_id'] = transId;
    if (pendingCmd) ackHeaders['cmd_code'] = pendingCmd;

    res.writeHead(200, ackHeaders);
    return res.end();
  }

  // 4. Respon untuk ADMS / ICLOCK getrequest / pushver handshake
  if (urlPath && urlPath.includes('getrequest')) {
    res.setHeader('Content-Type', 'text/plain');
    return res.send(pendingCmd ? `${pendingCmd}\n` : `C:101:DATA QUERY ATTLOG\n`);
  }

  if (req.method === 'GET' || (req.query && (req.query.options === 'all' || req.query.pushver))) {
    res.setHeader('Content-Type', 'text/plain');
    return res.send(`GET OPTION FROM: ${sn}\nStamp=9999\nOpStamp=9999\nErrorDelay=30\nDelay=10\nTransTimes=00:00;14:00\nTransInterval=1\nTransFlag=1111111111\nRealtime=1\nEncrypt=0\n`);
  }

  res.setHeader('Content-Type', 'text/plain');
  return res.send(count > 0 ? `OK: ${count}` : 'OK');
};

// Catch-all middleware for Push device requests
app.use((req: any, res: any, next: any) => {
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').replace('::ffff:', '');
  const url = req.originalUrl || req.url || '';
  const requestCode = req.headers['request_code'] || req.headers['cmd_id'];
  const devId = req.headers['dev_id'];
  const isMachineQuery = req.query && (req.query.SN || req.query.sn || req.query.pushver || req.query.options);

  const isAdmsPath = url.includes('/iclock') || 
                     url.includes('/cdata') || 
                     url.includes('/getrequest') || 
                     url.includes('/devicecmd') || 
                     url.startsWith('/api/fingerspot');

  const isMachineDevice = requestCode || 
                          devId || 
                          isMachineQuery || 
                          isAdmsPath || 
                          (req.method === 'POST' && (clientIp.includes('192.168.8.201') || req.headers['content-type']?.includes('octet-stream')));

  if (isMachineDevice) {
    return handleAdmsPush(req, res);
  }

  next();
});

const admsRoutes = [
  '/iclock/cdata',
  '/iclock/cdata.aspx',
  '/iclock/getrequest',
  '/iclock/devicecmd',
  '/cdata',
  '/cdata.aspx',
  '/getrequest',
  '/api/fingerspot/push'
];

admsRoutes.forEach(route => {
  app.get(route, handleAdmsPush);
  app.post(route, handleAdmsPush);
});

// PR-C: rate limit percobaan login (fixed window 15 menit).
// SENGAJA tanpa kunci IP — pegawai bisa login dari mana saja, termasuk jaringan
// seluler (IP berubah & berbagi CGNAT), jadi limit per-IP akan salah sasaran.
// - Login pegawai (PIN-only): limit GLOBAL 20 gagal / 15 menit untuk seluruh
//   endpoint, karena tanpa identitas akun tidak ada kunci per-akun sebelum login.
// - Login admin: limit 5 gagal / 15 menit per username (username dikirim sebelum login).
// Hanya kegagalan (401) yang dihitung; login berhasil tidak memakan jatah.
// Counter hidup di memori proses — reset saat container restart (jendela cuma 15 menit).
const employeeLoginLimiter = createFixedWindowLimiter(20, 15 * 60 * 1000);
const adminLoginLimiter = createKeyedLimiter(5, 15 * 60 * 1000);

function loginRateLimited(res: any, check: LimitCheck) {
  res.setHeader('Retry-After', String(check.retryAfterSeconds));
  return res.status(429).json({
    success: false,
    message: `Terlalu banyak percobaan login. Coba lagi dalam ${check.retryAfterMinutes} menit.`,
  });
}

// --- AUTH & LOGIN ---
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const adminKey = String(username ?? '');
  const adminLimit = adminLoginLimiter.check(adminKey);
  if (adminLimit.limited) return loginRateLimited(res, adminLimit);
  const user = await prisma.user.findFirst({
    where: { username, password }
  });
  if (user) {
    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: '4h', algorithm: 'HS256' }
    );
    res.json({ 
      success: true, 
      token,
      user: { username: user.username, role: user.role } 
    });
  } else {
    adminLoginLimiter.recordFailure(adminKey);
    res.status(401).json({ 
      success: false, 
      message: 'Username atau Password salah' 
    });
  }
});

app.post('/api/login/employee', async (req, res) => {
  const { id, pin } = req.body;
  const employeeLimit = employeeLoginLimiter.check();
  if (employeeLimit.limited) return loginRateLimited(res, employeeLimit);
  
  let employee;
  if (id) {
    employee = await prisma.employee.findFirst({
        where: { id: parseInt(String(id)), pin: String(pin) }
    });
  } else {
    // Login hanya dengan PIN
    employee = await prisma.employee.findUnique({
        where: { pin: String(pin) }
    });
  }

  if (employee) {
    const token = jwt.sign(
      { id: employee.id, username: employee.name, role: 'EMPLOYEE' },
      JWT_SECRET,
      { expiresIn: '7d', algorithm: 'HS256' }
    );
    res.json({ 
      success: true, 
      token,
      user: { id: employee.id, username: employee.name, role: 'EMPLOYEE' } 
    });
  } else {
    employeeLoginLimiter.recordFailure();
    res.status(401).json({ 
      success: false, 
      message: 'NIP atau PIN salah' 
    });
  }
});

// Jalur Baru: Hanya untuk data Publik (Aman untuk halaman Login)
app.get('/api/settings/public', async (req, res) => {
  const publicKeys = ['app_name', 'school_name', 'school_logo'];
  const settings = await prisma.systemsetting.findMany({
    where: { key: { in: publicKeys } }
  });
  res.json(settings);
});

// Middleware for authentication
const authenticateToken = (req: any, res: any, next: any) => {
  const authHeader = req.headers['authorization'];
  // Allow token from query string (required for EventSource SSE)
  const token = (authHeader && authHeader.split(' ')[1]) || req.query.token;

  if (!token) return res.status(401).json({ message: 'Akses ditolak. Silakan login.' });

  jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }, (err: any, user: any) => {
    if (err) return res.status(403).json({ message: 'Sesi berakhir. Silakan login kembali.' });
    req.user = user;
    next();
  });
};

// HANYA LINDUNGI JALUR /api (Kecuali Login & Public)
app.use('/api', (req: any, res: any, next: any) => {
  const publicRoutes = ['/login', '/login/employee', '/settings/public'];
  if (publicRoutes.includes(req.path)) return next();
  authenticateToken(req, res, next);
});

// Otorisasi berbasis role: token EMPLOYEE hanya boleh membaca laporan kehadiran dirinya sendiri.
// Semua endpoint /api lain khusus ADMIN (termasuk backup, restore, dan hapus data).
app.use('/api', (req: any, res: any, next: any) => {
  const publicRoutes = ['/login', '/login/employee', '/settings/public'];
  if (publicRoutes.includes(req.path)) return next();
  const u = (req as any).user;
  if (!u) return res.status(401).json({ message: 'Akses ditolak. Silakan login.' });
  if (u.role === 'ADMIN') return next();
  if (
    u.role === 'EMPLOYEE' &&
    req.method === 'GET' &&
    req.path === '/reports/detailed' &&
    String(req.query.employeeId) === String(u.id)
  ) return next();
  return res.status(403).json({ message: 'Akses ditolak. Role Anda tidak memiliki izin untuk sumber daya ini.' });
});

// Auto-seed Initial Admin — kredensial WAJIB dari environment (ADMIN_USERNAME & ADMIN_PASSWORD).
// Jika env tidak diisi, seed dilewati. Admin yang sudah ada di database tidak terpengaruh.
const seedAdmin = async () => {
  try {
    const username = process.env.ADMIN_USERNAME;
    const password = process.env.ADMIN_PASSWORD;
    if (!username || !password) {
      console.warn('⚠️ ADMIN_USERNAME/ADMIN_PASSWORD tidak diisi — seed admin dilewati.');
      return;
    }
    const adminExists = await prisma.user.findUnique({
      where: { username }
    });
    if (!adminExists) {
      await prisma.user.create({
        data: {
          username,
          password,
          role: 'ADMIN'
        }
      });
      console.log(`✅ Admin user "${username}" seeded successfully.`);
    }
  } catch (error) {
    console.error('❌ Failed to seed admin user:', error);
  }
};
seedAdmin();

// --- SAFETY SHIELD (Cegah Server Mati Jika Mesin Error) ---
process.on('uncaughtException', (err) => {
  console.error('[CRITICAL ERROR - UNCAUGHT]:', err.message);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('[CRITICAL ERROR - UNHANDLED REJECTION]:', reason);
});

// --- MASTER DATA & CONFIG ---

// Categories & Timetables
app.get('/api/categories', async (req, res) => {
  const categories = await prisma.category.findMany({ include: { timetable: true } });
  res.json(categories);
});

app.post('/api/categories', async (req, res) => {
  const { name } = req.body;
  const category = await prisma.category.create({ data: { name } });
  res.json(category);
});

app.get('/api/timetables', async (req, res) => {
  const timetables = await prisma.timetable.findMany({ include: { category: true } });
  res.json(timetables);
});

app.post('/api/timetables', async (req, res) => {
  try {
    const { categoryId, ...rest } = req.body;
    const timetable = await prisma.timetable.create({ 
      data: { 
        ...rest, 
        categoryId: categoryId ? parseInt(String(categoryId)) : null 
      } 
    });
    res.json(timetable);
  } catch (error) {
    console.error("[Create Timetable Error]", error);
    res.status(500).json({ error: 'Gagal membuat jadwal' });
  }
});

app.put('/api/timetables/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const { categoryId, ...rest } = req.body;
    // Bekukan field waktu timetable yang sudah terpakai penugasan masa lalu:
    // mengubahnya akan menilai ulang bulan-bulan sebelumnya.
    const TIME_FIELDS = ['jamMasuk', 'jamPulang', 'mulaiScanIn', 'akhirScanIn', 'mulaiScanOut', 'akhirScanOut', 'days'];
    const existingTt: any = await prisma.timetable.findUnique({ where: { id } });
    if (existingTt && TIME_FIELDS.some(f => rest[f] !== undefined && String(rest[f]) !== String(existingTt[f] ?? ''))) {
      const usedBy = await prisma.shiftpatternitem.findFirst({ where: { timetableId: id }, select: { patternId: true } });
      if (usedBy) {
        const firstUse = await prisma.employeepattern.findFirst({ where: { patternId: usedBy.patternId }, orderBy: { startDate: 'asc' } });
        const todayStart = new Date(); todayStart.setHours(0,0,0,0);
        if (firstUse && new Date(firstUse.startDate) < todayStart) {
          return res.status(409).json({ error: 'Jadwal ini sudah terpakai pada penugasan sejak ' + new Date(firstUse.startDate).toISOString().slice(0,10) + '. Mengubah jamnya akan mengubah penilaian bulan-bulan sebelumnya — buat jadwal (timetable) baru untuk perubahan.' });
        }
      }
    }
    const timetable = await prisma.timetable.update({ 
      where: { id }, 
      data: { 
        ...rest, 
        categoryId: categoryId ? parseInt(String(categoryId)) : null 
      } 
    });
    res.json(timetable);
  } catch (error) {
    console.error("[Update Timetable Error]", error);
    res.status(500).json({ error: 'Gagal memperbarui jadwal' });
  }
});

app.delete('/api/timetables/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const usedBy = await prisma.shiftpatternitem.findFirst({ where: { timetableId: id } });
  if (usedBy) {
    return res.status(409).json({ error: 'Jadwal ini masih dipakai dalam pola shift dan tidak dapat dihapus.' });
  }
  await prisma.timetable.delete({ where: { id } });
  res.json({ success: true });
});

// Shift Patterns
app.get('/api/patterns', async (req, res) => {
  const patterns = await prisma.shiftpattern.findMany({
    include: { shiftpatternitem: { include: { timetable: true } } }
  });
  // Map back to 'items' for frontend compatibility
  const mappedPatterns = patterns.map(p => ({
    ...p,
    items: p.shiftpatternitem
  }));
  res.json(mappedPatterns);
});

app.post('/api/patterns', async (req, res) => {
  const { name, category, cycleDays, startDate, items } = req.body;
  try {
    const pattern = await prisma.shiftpattern.create({
      data: {
        name,
        category,
        // cycleDays dihormati apa adanya: pola lokal memakai idiom dua blok
        // mingguan (14 item) dengan siklus 7 — item di luar siklus adalah
        // blok alternatif yang memang tidak dievaluasi.
        cycleDays: parseInt(cycleDays) || 7,
        startDate: startDate ? new Date(startDate) : null,
        ...(items && items.length > 0 ? {
          shiftpatternitem: {
            create: items.map((it: any) => ({
              dayNumber: parseInt(it.dayNumber),
              timetableId: parseInt(it.timetableId)
            }))
          }
        } : {})
      }
    });
    res.json(pattern);
  } catch (error) {
    res.status(500).json({ error: 'Gagal simpan pola' });
  }
});
app.put('/api/patterns/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const { name, category, cycleDays, startDate } = req.body;
  try {
    const existingPat: any = await prisma.shiftpattern.findUnique({ where: { id }, include: { shiftpatternitem: true } });
    if (!existingPat) return res.status(404).json({ error: 'Pola tidak ditemukan' });
    const cycleChanged = cycleDays !== undefined && parseInt(cycleDays) !== existingPat.cycleDays;
    const startChanged = startDate !== undefined && String(startDate).slice(0,10) !== (existingPat.startDate ? new Date(existingPat.startDate).toISOString().slice(0,10) : '');
    if (cycleChanged || startChanged) {
      const firstUse = await prisma.employeepattern.findFirst({ where: { patternId: id }, orderBy: { startDate: 'asc' } });
      const todayStart = new Date(); todayStart.setHours(0,0,0,0);
      if (firstUse && new Date(firstUse.startDate) < todayStart) {
        return res.status(409).json({ error: 'Pola ini sudah dipakai penugasan sejak ' + new Date(firstUse.startDate).toISOString().slice(0,10) + '. Mengubah siklus/tanggal mulainya akan mengubah penilaian bulan-bulan sebelumnya — buat pola baru untuk perubahan.' });
      }
    }
    const pattern = await prisma.shiftpattern.update({
      where: { id },
      data: { 
        name, 
        category, 
        cycleDays, 
        startDate: startDate ? new Date(startDate) : undefined 
      }
    });
    res.json(pattern);
  } catch (error) { res.status(500).json({ error: 'Gagal update pola' }); }
});

app.post('/api/patterns/:id/items', async (req, res) => {
  const id = parseInt(req.params.id);
  const { items } = req.body;
  try {
    // Bekukan isi pola yang sudah terpakai penugasan masa lalu: menimpa item
    // akan menilai ulang semua bulan yang memakai pola ini.
    const firstUse = await prisma.employeepattern.findFirst({ where: { patternId: id }, orderBy: { startDate: 'asc' } });
    const todayStart = new Date(); todayStart.setHours(0,0,0,0);
    if (firstUse && new Date(firstUse.startDate) < todayStart) {
      return res.status(409).json({ error: 'Pola ini sudah dipakai penugasan sejak ' + new Date(firstUse.startDate).toISOString().slice(0,10) + '. Isinya tidak dapat diubah agar riwayat penilaian tidak berubah — buat pola baru untuk perubahan.' });
    }
    const validItems = items.filter((it: any) => it.timetableId);
    await prisma.$transaction(async (tx) => {
      await tx.shiftpatternitem.deleteMany({ where: { patternId: id } });
      await tx.shiftpatternitem.createMany({
        data: validItems.map((it: any) => ({
          patternId: id,
          dayNumber: parseInt(it.dayNumber),
          timetableId: parseInt(it.timetableId)
        }))
      });
    });
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: 'Gagal simpan item pola' }); }
});

app.delete('/api/patterns/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const usedCount = await prisma.employeepattern.count({ where: { patternId: id } });
  if (usedCount > 0) {
    return res.status(409).json({ error: 'Pola ini sudah terpakai dalam penugasan pegawai dan tidak dapat dihapus karena akan menghapus riwayat penilaian.' });
  }
  await prisma.shiftpatternitem.deleteMany({ where: { patternId: id } });
  await prisma.employeepattern.deleteMany({ where: { patternId: id } });
  await prisma.shiftpattern.delete({ where: { id } });
  res.json({ success: true });
});

// --- PENUGASAN POLA SHIFT (anti-korup) ---
// Periode penugasan adalah RIWAYAT penilaian: baris lama tidak boleh tumpang
// tindih dan tanggal selesai tidak boleh mendahului tanggal mulai. Penugasan
// baru hanya boleh menutup periode AKTIF (endDate null) pada tanggal >=
// tanggal mulainya, atau mulai setelah periode tertutup terakhir berakhir.
// Penugasan bertanggal mundur ke masa yang sudah tertutup DITOLAK agar
// penilaian bulan-bulan sebelumnya tidak berubah. Koreksi riwayat yang sudah
// terlanjur korup dilakukan lewat skrip server/scripts/fix-shift-periods.ts.
const startOfDayLocal = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };

async function assignEmployeePattern(tx: any, employeeId: number, patternId: number, startDateRaw: any): Promise<void> {
  const newStart = startOfDayLocal(new Date(startDateRaw || new Date()));
  if (isNaN(newStart.getTime())) throw new Error('Tanggal mulai penugasan tidak valid');
  const newTs = newStart.getTime();
  const fmt = (d: any) => new Date(d).toISOString().slice(0, 10);
  const periods = await tx.employeepattern.findMany({
    where: { employeeId },
    orderBy: [{ startDate: 'asc' }, { id: 'asc' }]
  });
  for (const p of periods) {
    if (!p.endDate) continue;
    const sTs = startOfDayLocal(new Date(p.startDate)).getTime();
    const eTs = startOfDayLocal(new Date(p.endDate)).getTime();
    if (eTs >= sTs && newTs >= sTs && newTs <= eTs) {
      throw new Error(`Tanggal mulai ${fmt(newStart)} masuk ke periode shift yang sudah tertutup (${fmt(p.startDate)} s.d. ${fmt(p.endDate)}). Penugasan tidak boleh mengubah riwayat.`);
    }
    if (newTs <= eTs) {
      throw new Error(`Tanggal mulai ${fmt(newStart)} mendahului akhir periode sebelumnya (${fmt(p.endDate)}). Penugasan tidak boleh mengubah riwayat.`);
    }
  }
  const active = periods
    .filter((p: any) => !p.endDate)
    .sort((a: any, b: any) => new Date(b.startDate).getTime() - new Date(a.startDate).getTime() || b.id - a.id)[0];
  if (active) {
    const aTs = startOfDayLocal(new Date(active.startDate)).getTime();
    if (newTs < aTs) {
      throw new Error(`Tanggal mulai ${fmt(newStart)} mendahului periode aktif yang berjalan sejak ${fmt(active.startDate)}. Penugasan tidak boleh mengubah riwayat.`);
    }
    if (newTs === aTs) {
      // Koreksi pola pada hari yang sama: ganti pola periode aktif di tempat.
      if (active.patternId !== patternId) {
        await tx.employeepattern.update({ where: { id: active.id }, data: { patternId } });
      }
      return;
    }
    await tx.employeepattern.update({
      where: { id: active.id },
      data: { endDate: new Date(newTs - 86400000) }
    });
  }
  await tx.employeepattern.create({
    data: { employeeId, patternId, startDate: newStart }
  });
}

// Employees & Assignments
app.get('/api/employees', async (req, res) => {
  const employees = await prisma.employee.findMany({
    include: { 
      employeepattern: { include: { shiftpattern: true }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } 
    },
    orderBy: { id: 'asc' }
  });
  // Map back to 'assignedPatterns' and 'pattern' for frontend compatibility
  const mappedEmployees = employees.map(e => ({
    ...e,
    assignedPatterns: e.employeepattern.map((ap: any) => ({
      ...ap,
      pattern: ap.shiftpattern
    }))
  }));
  res.json(mappedEmployees);
});

app.post('/api/employees', async (req, res) => {
  const { id, name, nip, role, transportRate, patternId, patternStartDate, pin, category } = req.body;
  const empId = parseInt(id);
  const empCat = String(category || 'UMUM').toUpperCase();
  const employee = await prisma.employee.upsert({
    where: { id: empId },
    update: { 
      name, 
      nip, 
      role, 
      transportRate: parseFloat(String(transportRate || 0)),
      pin: pin ? String(pin) : undefined,
      category: empCat,
      isSertifikasi: empCat === 'SERTIFIKASI',
      updatedAt: new Date()
    },
    create: { 
      id: empId, 
      name, 
      nip, 
      role, 
      transportRate: parseFloat(String(transportRate || 0)),
      pin: pin ? String(pin) : undefined,
      category: empCat,
      isSertifikasi: empCat === 'SERTIFIKASI',
      updatedAt: new Date()
    }
  });

  if (patternId && patternId !== 'none') {
    try {
      await assignEmployeePattern(prisma, empId, parseInt(String(patternId)), patternStartDate);
    } catch (e: any) {
      return res.status(400).json({ error: e.message || 'Penugasan pola ditolak' });
    }
  }
  res.json(employee);
});

app.put('/api/employees/:id', async (req, res) => {
  const { name, nip, role, transportRate, pin, category } = req.body;
  const empId = parseInt(req.params.id);
  try {
    const updateData: any = { 
      name, 
      nip, 
      role, 
      transportRate: parseFloat(String(transportRate || 0)),
      pin: pin ? String(pin) : undefined
    };
    if (category) {
      const empCat = String(category).toUpperCase();
      updateData.category = empCat;
      updateData.isSertifikasi = empCat === 'SERTIFIKASI';
    }
    const employee = await prisma.employee.update({
      where: { id: empId },
      data: updateData
    });
    res.json(employee);
  } catch (error) {
    console.error("[Update Employee Error]", error);
    res.status(500).json({ error: 'Gagal memperbarui data pegawai' });
  }
});

app.post('/api/employees/bulk-pattern', async (req, res) => {
  const { employeeIds, patternId, startDate } = req.body;
  const failures: any[] = [];
  for (const id of employeeIds) {
    try {
      await assignEmployeePattern(prisma, id, parseInt(patternId), startDate);
    } catch (e: any) {
      failures.push({ employeeId: id, error: e.message || 'Penugasan ditolak' });
    }
  }
  if (failures.length > 0) {
    return res.status(422).json({
      success: false,
      error: `${failures.length} dari ${employeeIds.length} pegawai gagal di-plot karena tanggalnya mengubah riwayat`,
      failures
    });
  }
  res.json({ success: true });
});

// Koreksi pola satu periode riwayat — jalur eksplisit, BUKAN penugasan baru.
// Hanya menukar patternId pada baris periode yang sudah ada; tanggal mulai/akhir TIDAK
// diubah, sehingga tidak menggeser, memotong, atau menumpuk periode lain. Guard
// assignEmployeePattern tetap berlaku penuh untuk penugasan biasa (POST /employees &
// bulk-pattern); endpoint ini khusus untuk koreksi riwayat yang disadari dampaknya
// (rekap & honor bulan terkait akan berubah saat dihitung ulang).
app.put('/api/employees/:id/patterns/:periodId', async (req, res) => {
  const employeeId = parseInt(req.params.id);
  const periodId = parseInt(req.params.periodId);
  const patternId = parseInt(req.body.patternId);
  if (!employeeId || !periodId || !patternId) {
    return res.status(400).json({ error: 'ID pegawai, ID periode, dan pola baru wajib diisi' });
  }
  try {
    const period = await prisma.employeepattern.findUnique({ where: { id: periodId } });
    if (!period || period.employeeId !== employeeId) {
      return res.status(404).json({ error: 'Periode shift tidak ditemukan untuk pegawai ini' });
    }
    const pattern = await prisma.shiftpattern.findUnique({ where: { id: patternId } });
    if (!pattern) return res.status(404).json({ error: 'Pola shift tidak ditemukan' });
    if (period.patternId === patternId) {
      return res.json({ success: true, unchanged: true, period });
    }
    const updated = await prisma.employeepattern.update({
      where: { id: periodId },
      data: { patternId }
    });
    res.json({ success: true, period: updated });
  } catch (error) {
    console.error('[Correct Period Error]', error);
    res.status(500).json({ error: 'Gagal mengoreksi periode shift' });
  }
});

app.delete('/api/employees/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    await prisma.employeepattern.deleteMany({ where: { employeeId: id } });
    await prisma.attendance.deleteMany({ where: { employeeId: id } });
    await prisma.honor.deleteMany({ where: { employeeId: id } });
    await prisma.employeeshift.deleteMany({ where: { employeeId: id } });
    await prisma.employee.delete({ where: { id } });
    res.json({ success: true });
  } catch (error) {
    console.error("[Delete Employee Error]", error);
    res.status(500).json({ error: 'Gagal menghapus pegawai' });
  }
});

// Device Management
// Settings
app.get('/api/settings', async (req, res) => {
  const settings = await prisma.systemsetting.findMany();
  res.json(settings);
});

app.get('/api/devices', async (req, res) => {
  const devices = await prisma.device.findMany();
  res.json(devices);
});

app.post('/api/devices', async (req, res) => {
  try {
    const { name, ipAddress, port, password } = req.body;
    const numericPort = parseInt(String(port)) || 4370;
    const device = await prisma.device.upsert({
      where: { ipAddress },
      update: { name, port: numericPort, password: password || null, isActive: true },
      create: { name, ipAddress, port: numericPort, password: password || null, isActive: true }
    });
    res.json(device);
  } catch (error: any) {
    console.error("[Create Device Error]", error);
    res.status(500).json({ error: 'Gagal menambahkan mesin: ' + (error?.message || 'Error') });
  }
});

app.delete('/api/devices/:id', async (req, res) => {
  await prisma.device.delete({ where: { id: parseInt(req.params.id) } });
  res.json({ success: true });
});

app.post('/api/employees/bulk-delete', async (req, res) => {
  const { ids } = req.body;
  if (!ids || !Array.isArray(ids)) return res.status(400).json({ error: 'ID tidak valid' });
  
  try {
    const numericIds = ids.map(Number);
    await prisma.employeepattern.deleteMany({ where: { employeeId: { in: numericIds } } });
    await prisma.attendance.deleteMany({ where: { employeeId: { in: numericIds } } });
    await prisma.honor.deleteMany({ where: { employeeId: { in: numericIds } } });
    await prisma.employeeshift.deleteMany({ where: { employeeId: { in: numericIds } } });
    await prisma.employee.deleteMany({ where: { id: { in: numericIds } } });
    res.json({ success: true });
  } catch (error) {
    console.error("[Bulk Delete Error]", error);
    res.status(500).json({ error: 'Gagal hapus massal: ' + (error instanceof Error ? error.message : 'Unknown') });
  }
});

// Cek status mesin (Versi ringkas untuk tombol Hubungkan)
app.get('/api/machine/status', async (req, res) => {
  try {
    const firstDevice = await prisma.device.findFirst({ where: { isActive: true } });
    if (!firstDevice) return res.json({ status: 'No Device', dbCount: 0 });

    const zk = new ZKLib(firstDevice.ipAddress, firstDevice.port, 12000, 5000); 
    await zk.createSocket();
    const info = await zk.getInfo();
    
    let userCount = 0;
    try {
      const users = await zk.getUsers();
      userCount = users.data?.length || info.userCount || 0;
    } catch (uErr) {
      console.warn("[Status] Gagal ambil user list, gunakan info fallback");
      userCount = info.userCount || 0;
    }

    await zk.disconnect();
    
    const dbCount = await prisma.attendance.count();
    res.json({ 
      status: 'Connected', 
      dbCount,
      info: { 
        logCount: info.logCount || 0, 
        userCount: userCount 
      }
    });
  } catch (error) {
    console.error("[Status Error]", error);
    const dbCount = await prisma.attendance.count().catch(() => 0);
    res.json({ status: 'Error', dbCount });
  }
});

app.get('/api/machine/status/:id', async (req, res) => {
  const device = await prisma.device.findUnique({ where: { id: parseInt(req.params.id) } });
  if (!device) return res.status(404).json({ error: 'Device not found' });

  if (device.port === 3001) {
    const userCount = await prisma.employee.count();
    const logCount = await prisma.attendance.count({ where: { deviceId: device.id } });
    return res.json({ status: 'Connected', info: { userCount, logCount, isPush: true } });
  }

  const zk = new ZKLib(device.ipAddress, device.port, 5000, 4000);
  try {
    await zk.createSocket();
    const info = await zk.getInfo();
    await zk.disconnect();
    res.json({ status: 'Connected', info });
  } catch (error) {
    // Raw TCP Socket Fallback Ping
    const isRawTcpAlive = await new Promise((resolve) => {
      const net = require('net');
      const socket = new net.Socket();
      socket.setTimeout(2500);
      socket.on('connect', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => { socket.destroy(); resolve(false); });
      socket.on('timeout', () => { socket.destroy(); resolve(false); });
      socket.connect(device.port, device.ipAddress);
    });

    if (isRawTcpAlive) {
      const userCount = await prisma.employee.count();
      const logCount = await prisma.attendance.count({ where: { deviceId: device.id } });
      return res.json({ status: 'Connected', info: { userCount, logCount, isTcpConnected: true } });
    }

    const isPushActive = device.lastSync && (new Date().getTime() - new Date(device.lastSync).getTime() < 15 * 60 * 1000);
    if (isPushActive) {
      const userCount = await prisma.employee.count();
      const logCount = await prisma.attendance.count({ where: { deviceId: device.id } });
      res.json({ status: 'Connected', info: { userCount, logCount, isPush: true } });
    } else {
      res.json({ status: 'Error' });
    }
  }
});



// --- ATTENDANCE & SYNC ---

app.get('/api/logs', async (req, res) => {
  const { search, startDate, endDate, deviceId } = req.query;
  let where: any = {};
  if (search) where.employee = { name: { contains: String(search) } };
  if (deviceId && deviceId !== 'all') where.deviceId = parseInt(String(deviceId));
  if (startDate || endDate) {
    where.timestamp = {};
    if (startDate) where.timestamp.gte = new Date(String(startDate));
    if (endDate) where.timestamp.lte = new Date(new Date(String(endDate)).setHours(23,59,59));
  } else {
    // Default: Tampilkan hanya data di tahun sekarang (dinamis)
    const currentYear = new Date().getFullYear();
    where.timestamp = {
      gte: new Date(`${currentYear}-01-01`),
      lte: new Date(`${currentYear}-12-31T23:59:59`)
    };
  }
  const logs = await prisma.attendance.findMany({
        where, include: { employee: true }, orderBy: { timestamp: 'desc' }, take: 1000
  });
  res.json({ logs });
});

app.post('/api/attendance/import-file', upload.single('file'), async (req: any, res: any) => {
  if (!req.file) return res.status(400).json({ error: 'File tidak ditemukan' });

  try {
    const filePath = req.file.path;
    const content = fs.readFileSync(filePath, 'utf-8');
    fs.unlinkSync(filePath); // Bersihkan file temporary

    const lines = content.split(/\r?\n/).filter((l: string) => l.trim().length > 0);
    let savedCount = 0;

    const employees = await prisma.employee.findMany();
    const empMap = new Map();
    for (const e of employees) {
      empMap.set(String(e.id), e);
      if (e.fingerId) empMap.set(String(e.fingerId).trim(), e);
      if (e.nip) empMap.set(String(e.nip).trim(), e);
      if (e.cardNo) empMap.set(String(e.cardNo).trim(), e);
    }

    const defaultDevice = await prisma.device.findFirst({
      where: {
        OR: [
          { port: 3001 },
          { port: 8085 },
          { ipAddress: { contains: '192.168.8.201' } },
          { name: { contains: 'FINGERSPOT' } },
          { name: { contains: 'REVO' } },
          { isActive: true }
        ]
      }
    });
    const deviceId = defaultDevice ? defaultDevice.id : (await prisma.device.findFirst())?.id || 1;

    for (const line of lines) {
      const cleanLine = line.replace(/^["']|["']$/g, '').trim();
      const parts = cleanLine.split(/[\t,; ]+/).filter((p: string) => p.length > 0);
      if (parts.length < 2) continue;

      const pinStr = parts[0].trim().replace(/[^\w-]/g, '');
      let timeStr = parts[1].trim();

      if (!timeStr.includes(':') && parts[2] && parts[2].includes(':')) {
        timeStr = `${parts[1]} ${parts[2]}`;
      }

      if (!/\d{2,4}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}\d{2}\d{2}/.test(timeStr)) continue;

      const strippedPin = pinStr.replace(/^0+/, '');
      const emp = empMap.get(pinStr) || empMap.get(strippedPin);

      if (emp) {
        try {
          const cleanTimeStr = timeStr.includes('T') ? timeStr : timeStr.replace(' ', 'T');
          const timestamp = new Date(cleanTimeStr.includes('+') ? cleanTimeStr : `${cleanTimeStr}+07:00`);

          if (!isNaN(timestamp.getTime())) {
            const localHour = (timestamp.getUTCHours() + 7) % 24;
            const checkType = localHour < 12 ? 'CHECK IN' : 'CHECK OUT';

            await prisma.attendance.upsert({
              where: { employeeId_timestamp: { employeeId: emp.id, timestamp } },
              update: { isManual: false, type: checkType, deviceId },
              create: { employeeId: emp.id, timestamp, type: checkType, isManual: false, deviceId }
            });
            savedCount++;
          }
        } catch (err) {}
      }
    }

    res.json({
      success: true,
      count: savedCount,
      message: `Berhasil mengimpor ${savedCount} log presensi dari file!`
    });
  } catch (error: any) {
    console.error("Import Log Error:", error);
    res.status(500).json({ error: error.message || 'Gagal memproses file' });
  }
});

app.post('/api/attendance/manual', async (req, res) => {
  const { employeeId, date, time, type } = req.body;
  // Pastikan jam menggunakan format HH:mm
  const timeStr = time.replace('.', ':');
  // Buat tanggal dalam konteks waktu lokal Indonesia (UTC+7)
  const timestamp = new Date(`${date}T${timeStr}:00+07:00`);
  
  const checkType = type === 'IN' ? 'CHECK IN' : 'CHECK OUT';
  
  await prisma.attendance.upsert({
    where: { employeeId_timestamp: { employeeId: parseInt(employeeId), timestamp } },
    update: { isManual: true, type: checkType },
    create: { employeeId: parseInt(employeeId), timestamp, type: checkType, isManual: true }
  });
  res.json({ success: true });
});

app.delete('/api/attendance/manual', async (req, res) => {
  const { employeeId, date, type } = req.query; // type: 'IN' or 'OUT'
  try {
    const empId = parseInt(String(employeeId));
    const targetDate = new Date(`${date}T00:00:00+07:00`);
    const nextDate = new Date(targetDate.getTime() + 86400000);

    const emp = await prisma.employee.findUnique({
      where: { id: empId },
      include: { employeepattern: { include: { shiftpattern: { include: { shiftpatternitem: { include: { timetable: true } } } } }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } }
    });

    if (!emp) return res.status(404).json({ error: 'Pegawai tidak ditemukan' });

    let timetable: any = null;
    const ep = emp.employeepattern[0];
    if (ep && ep.shiftpattern?.startDate) {
        const dS = new Date(ep.shiftpattern.startDate); dS.setHours(0,0,0,0);
        const dC = new Date(targetDate); dC.setHours(0,0,0,0);
        const diff = Math.round((dC.getTime() - dS.getTime()) / 86400000);
        if (diff >= 0) {
            const dy = (diff % ep.shiftpattern.cycleDays) + 1;
            const ci = ep.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dy);
            timetable = ci?.timetable;
        }
    }

    const logs = await prisma.attendance.findMany({
        where: { employeeId: empId, timestamp: { gte: targetDate, lte: nextDate } }
    });

    const manualLogs = logs.filter(l => l.isManual);
    if (manualLogs.length === 0) return res.json({ success: true });

    let toDelete: any[] = [];
    if (timetable) {
      const [thM, tmM] = timetable.jamMasuk.split(/[:.]/).map(Number);
      const [thP, tmP] = timetable.jamPulang.split(/[:.]/).map(Number);

      toDelete = manualLogs.filter(l => {
          const hStr = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false }).format(l.timestamp);
          const [lh, lm] = hStr.split(':').map(Number);
          const dM = Math.abs((lh * 60 + lm) - (thM * 60 + tmM));
          const dP = Math.abs((lh * 60 + lm) - (thP * 60 + tmP));
          return type === 'IN' ? dM <= dP : dP < dM;
      });
    } else {
      // Jika tidak ada jadwal, hapus log manual pertama (IN) atau terakhir (OUT)
      const sortedManual = [...manualLogs].sort((a,b) => a.timestamp.getTime() - b.timestamp.getTime());
      if (type === 'IN') toDelete = [sortedManual[0]];
      else if (sortedManual.length > 1) toDelete = [sortedManual[sortedManual.length-1]];
    }

    if (toDelete.length > 0) {
        await prisma.attendance.deleteMany({
            where: { id: { in: toDelete.map(d => d.id).filter(id => id !== undefined) } }
        });
    }

    res.json({ success: true });
  } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Gagal menghapus presensi' });
  }
});

app.get('/api/machine/storage', async (req, res) => {
  try {
    const activeDevices = await prisma.device.findMany({ where: { isActive: true } });
    if (activeDevices.length === 0) return res.json({ percentage: 0 });
    
    const dev = activeDevices[0];
    const zk = new ZKLib(dev.ipAddress, dev.port, 10000, 4000);
    await zk.createSocket();
    const storage = await zk.getStorageInfo();
    await zk.disconnect();
    
    const { attCount, attSize } = storage;
    const usedPercent = (attCount / attSize) * 100;
    const remainingPercent = Math.max(0, Math.floor(100 - usedPercent));

    res.json({ 
      used: attCount, 
      total: attSize, 
      percentage: remainingPercent 
    });
  } catch (error) {
    res.json({ percentage: 0, error: true });
  }
});

// Jalur 1: Sinkronisasi Log Absensi dengan Validasi Jadwal Ketat
const runSyncAll = async (onProgress?: (step: string, percent: number, details?: string) => void) => {
  const sendProgress = onProgress || ((step, percent, details) => console.log(`[Sync] ${step} (${percent}%) ${details || ''}`));
  
  try {
    const activeDevices = await prisma.device.findMany({ where: { isActive: true } });
    if (activeDevices.length === 0) {
        sendProgress('Tidak ada mesin aktif', 100);
        return;
    }
    const employees = await prisma.employee.findMany({
      include: { employeepattern: { include: { shiftpattern: { include: { shiftpatternitem: { include: { timetable: true } } } } }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } }
    });
    const empMap = new Map(employees.map(e => [e.id, e]));

    for (const dev of activeDevices) {
      if (dev.port === 3001) {
        sendProgress(`${dev.name}: Mode Push Server Aktif (Terkirim Otomatis)`, ((activeDevices.indexOf(dev) + 1) / activeDevices.length) * 100);
        continue;
      }
      try {
        sendProgress(`${dev.name}: Menghubungkan...`, (activeDevices.indexOf(dev) / activeDevices.length) * 100);
        
        const zk = new ZKLib(dev.ipAddress, dev.port, 10000, 4000);
        await zk.createSocket();
        
        const logs = await zk.getAttendances();
        await zk.disconnect(); 

        if (!logs || !logs.data || logs.data.length === 0) {
          sendProgress(`${dev.name}: Log mesin kosong`, ((activeDevices.indexOf(dev) + 1) / activeDevices.length) * 100);
          await prisma.device.update({ where: { id: dev.id }, data: { lastSync: new Date() } });
          continue;
        }

        const last = await prisma.attendance.findFirst({ where: { deviceId: dev.id }, orderBy: { timestamp: 'desc' } });
        // Mundur 7 hari untuk mengamankan data telat/jaringan putus
        const safeLastTs = last ? last.timestamp.getTime() - (7 * 24 * 60 * 60 * 1000) : 0;
        
        const logsToSave: any[] = [];
        for (const l of logs.data) {
          const uid = parseInt(l.deviceUserId);
          const tapTime = new Date(l.recordTime);
          const tapYear = tapTime.getFullYear();
          
          if (tapYear < 2020 || tapYear > 2030 || tapTime.getTime() <= safeLastTs || !empMap.has(uid)) continue;

          const emp = empMap.get(uid)!;
          const formatTime = (d: Date) => d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
          const nowTime = formatTime(tapTime);

          let type: string | null = null;

          // 1. Check Today's Schedule
          for (const ap of emp.employeepattern) {
              const tapTs = tapTime.getTime();
              const startTs = ap.startDate.getTime();
              const endTs = ap.endDate ? ap.endDate.getTime() + 86399999 : Infinity;
              if (tapTs < startTs || tapTs > endTs) continue;

              const diffDays = Math.floor((tapTs - startTs) / (1000 * 60 * 60 * 24));
              const dayOffset = (ap.startDate.getDay() + 6) % 7;
              const dayInCycle = ((diffDays + dayOffset) % ap.shiftpattern.cycleDays) + 1;
              const item = ap.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dayInCycle);
              if (item && item.timetable) {
                  const tt = item.timetable;
                  if (nowTime >= (tt.mulaiScanIn || '00:00') && nowTime <= (tt.akhirScanIn || '23:59')) type = 'CHECK IN';
                  else if (nowTime >= (tt.mulaiScanOut || '00:00') && nowTime <= (tt.akhirScanOut || '23:59')) type = 'CHECK OUT';
              }
          }

          // 2. Yesterday Check
          if (!type) {
              const yesterday = new Date(tapTime.getTime() - 86400000);
              for (const ap of emp.employeepattern) {
                  const yTs = yesterday.getTime();
                  const sTs = ap.startDate.getTime();
                  const eTs = ap.endDate ? ap.endDate.getTime() + 86399999 : Infinity;
                  if (yTs < sTs || yTs > eTs) continue;

                  const diffDays = Math.floor((yTs - sTs) / (1000 * 60 * 60 * 24));
                  const dayOffset = (ap.startDate.getDay() + 6) % 7;
                  const dayInCycle = ((diffDays + dayOffset) % ap.shiftpattern.cycleDays) + 1;
                  const item = ap.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dayInCycle);
                  if (item && item.timetable) {
                      const tt = item.timetable;
                      if (nowTime >= (tt.mulaiScanOut || '00:00') && nowTime <= (tt.akhirScanOut || '23:59')) type = 'CHECK OUT';
                  }
              }
          }

          if (!type) {
              const tapLocalHour = (tapTime.getUTCHours() + 7) % 24;
              type = tapLocalHour < 12 ? 'CHECK IN' : 'CHECK OUT';
          }
          logsToSave.push({ employeeId: uid, timestamp: tapTime, type, deviceId: dev.id });
        }

        if (logsToSave.length > 0) {
          await prisma.attendance.createMany({ data: logsToSave, skipDuplicates: true });
          sendProgress(`${dev.name}: Berhasil sinkron ${logsToSave.length} log baru`, ((activeDevices.indexOf(dev) + 1) / activeDevices.length) * 100);
        } else {
          sendProgress(`${dev.name}: Tidak ada log baru`, ((activeDevices.indexOf(dev) + 1) / activeDevices.length) * 100);
        }
        await prisma.device.update({ where: { id: dev.id }, data: { lastSync: new Date() } });
      } catch (devErr: any) {
        console.error(`[Sync Error - ${dev.name}]`, devErr);
        sendProgress(`${dev.name}: GAGAL (${devErr.message || 'Koneksi Terputus'})`, ((activeDevices.indexOf(dev) + 1) / activeDevices.length) * 100);
      }
    }
    sendProgress('Sinkronisasi Selesai!', 100);
  } catch (err: any) { 
    console.error("[Sync Global Error]", err);
    sendProgress('ERROR KRITIS: ' + (err.message || 'Terjadi kesalahan sistem'), 100); 
  }
};

app.get('/api/machine/sync-all', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  
  await runSyncAll((step, percent, details) => {
    res.write(`data: ${JSON.stringify({ step, percent, details })}\n\n`);
  });
  
  res.end();
});

// Jalur Baru: Sinkronisasi PER MESIN SPECIFIC
app.get('/api/machine/sync-one/:id', async (req, res) => {
  const isSSE = req.headers.accept === 'text/event-stream';
  
  if (isSSE) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
  }
  
  const sendProgress = (step: string, percent: number) => {
    if (isSSE) res.write(`data: ${JSON.stringify({ step, percent })}\n\n`);
    console.log(`[Sync Device] ${step} (${percent}%)`);
  };
  
  const devId = parseInt(req.params.id);
  try {
    const dev = await prisma.device.findUnique({ where: { id: devId } });
    if (!dev) {
        if (isSSE) { sendProgress('Perangkat tidak ditemukan', 100); res.end(); }
        else return res.status(404).json({ error: 'Perangkat tidak ditemukan' });
        return;
    }

    // Jika Mesin Menggunakan Mode ADMS Push Server
    if (dev.port === 3001 || dev.port === 8085 || dev.ipAddress.includes('192.168.8.201') || dev.name.toUpperCase().includes('FINGERSPOT') || dev.name.toUpperCase().includes('PUSH') || dev.name.toUpperCase().includes('REVO')) {
        sendProgress(`${dev.name}: Mengirim perintah GET_LOG_DATA ke mesin Fingerspot Push Server...`, 50);
        pendingPushCmds.set(dev.ipAddress, 'GET_LOG_DATA');
        pendingPushCmds.set('192.168.8.201', 'GET_LOG_DATA');
        await prisma.device.update({ where: { id: dev.id }, data: { lastSync: new Date() } });
        
        const deviceLogCount = await prisma.attendance.count({ where: { deviceId: dev.id } });
        sendProgress(`Mode Push Server Aktif (${deviceLogCount} log tersimpan)`, 100);
        
        if (isSSE) res.end();
        else res.json({ 
          success: true, 
          count: deviceLogCount, 
          totalInMachine: deviceLogCount, 
          message: `Berhasil mengirim perintah tarik log ke mesin ${dev.name} (Push Mode). Log akan masuk otomatis.` 
        });
        return;
    }

    sendProgress(`Menghubungkan ke ${dev.name}...`, 10);
    
    const employees = await prisma.employee.findMany({
      include: { employeepattern: { include: { shiftpattern: { include: { shiftpatternitem: { include: { timetable: true } } } } }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } }
    });
    const empMap = new Map(employees.map(e => [e.id, e]));

    const zk = new ZKLib(dev.ipAddress, dev.port, 40000, 10000);
    await zk.createSocket();
    
    sendProgress('Mengambil data log...', 40);
    const logs = await zk.getAttendances();
    await zk.disconnect();

    if (!logs || !logs.data || logs.data.length === 0) {
        await prisma.device.update({ where: { id: devId }, data: { lastSync: new Date() } });
        if (isSSE) { sendProgress('Log di mesin kosong', 100); res.end(); }
        else res.json({ success: true, message: 'Log kosong' });
        return;
    }

    sendProgress(`Memproses ${logs.data.length} log...`, 70);
    const last = await prisma.attendance.findFirst({ where: { deviceId: devId }, orderBy: { timestamp: 'desc' } });
    // Mundur 7 hari untuk mengamankan data telat/jaringan putus
    const safeLastTs = last ? last.timestamp.getTime() - (7 * 24 * 60 * 60 * 1000) : 0;
    
    const logsToSave: any[] = [];
    for (const l of logs.data) {
        const uid = parseInt(l.deviceUserId);
        const tapTime = new Date(l.recordTime);
        const tapYear = tapTime.getFullYear();
        if (tapYear < 2020 || tapYear > 2030 || tapTime.getTime() <= safeLastTs || !empMap.has(uid)) continue;

        const emp = empMap.get(uid)!;
        const formatTime = (d: Date) => d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
        const nowTime = formatTime(tapTime);

        let type: string | null = null;
        for (const ap of emp.employeepattern) {
            const diffDays = Math.floor((tapTime.getTime() - ap.startDate.getTime()) / (1000 * 60 * 60 * 24));
            const dayInCycle = (diffDays % ap.shiftpattern.cycleDays) + 1;
            const item = ap.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dayInCycle);
            if (item && item.timetable) {
                const tt = item.timetable;
                if (nowTime >= (tt.mulaiScanIn || '00:00') && nowTime <= (tt.akhirScanIn || '23:59')) type = 'CHECK IN';
                else if (nowTime >= (tt.mulaiScanOut || '00:00') && nowTime <= (tt.akhirScanOut || '23:59')) type = 'CHECK OUT';
            }
        }
        
        if (!type) {
            const yesterday = new Date(tapTime.getTime() - 86400000);
            for (const ap of emp.employeepattern) {
                const diffDays = Math.floor((yesterday.getTime() - ap.startDate.getTime()) / (1000 * 60 * 60 * 24));
                const dayInCycle = (diffDays % ap.shiftpattern.cycleDays) + 1;
                const item = ap.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dayInCycle);
                if (item && item.timetable) {
                    const tt = item.timetable;
                    if (nowTime >= (tt.mulaiScanOut || '00:00') && nowTime <= (tt.akhirScanOut || '23:59')) type = 'CHECK OUT';
                }
            }
        }

        if (!type) {
            const tapLocalHour = (tapTime.getUTCHours() + 7) % 24;
            type = tapLocalHour < 12 ? 'CHECK IN' : 'CHECK OUT';
        }
        logsToSave.push({ employeeId: uid, timestamp: tapTime, type, deviceId: devId });
    }

    if (logsToSave.length > 0) {
        await prisma.attendance.createMany({ data: logsToSave, skipDuplicates: true });
        sendProgress(`Berhasil: ${logsToSave.length} data baru`, 100);
    } else {
        sendProgress('Tidak ada data baru', 100);
    }

    await prisma.device.update({ where: { id: devId }, data: { lastSync: new Date() } });
    if (isSSE) res.end();
    else res.json({ success: true, count: logsToSave.length });

  } catch (err: any) {
    console.error("[Sync One Error]", err);
    if (isSSE) { sendProgress('GAGAL: ' + (err.message || 'Koneksi terputus'), 100); res.end(); }
    else res.status(500).json({ error: err.message || 'Koneksi terputus' });
  }
});

// Jalur 2: Sinkronisasi Pegawai (Akan dipanggil dari Halaman Pegawai)
app.get('/api/machine/sync-employees', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    const sendProgress = (step: string, percent: number, details?: string) => res.write(`data: ${JSON.stringify({ step, percent, details })}\n\n`);

    try {
        const activeDevices = await prisma.device.findMany({ where: { isActive: true } });
        if (activeDevices.length === 0) {
            sendProgress('Tidak ada mesin aktif', 100);
            res.end();
            return;
        }

        for (const dev of activeDevices) {
            try {
                sendProgress(`${dev.name}: Menghubungkan...`, (activeDevices.indexOf(dev) / activeDevices.length) * 100);
                const zk = new ZKLib(dev.ipAddress, dev.port, 20000, 5000);
                await zk.createSocket();

                sendProgress(`${dev.name}: Mengunduh Pegawai...`, 50);
                const users = await zk.getUsers();
                await zk.disconnect();

                if (!users || !users.data || users.data.length === 0) {
                    sendProgress(`${dev.name}: Tidak ada data pegawai`, ((activeDevices.indexOf(dev) + 1) / activeDevices.length) * 100);
                    continue;
                }

                sendProgress(`${dev.name}: Memproses ${users.data.length} pegawai...`, 80);
                for (const u of users.data) {
                    if (u.name && u.name.trim() !== '') {
                        await prisma.employee.upsert({
                            where: { id: parseInt(u.userId) },
                            update: { name: u.name, updatedAt: new Date() },
                            create: { id: parseInt(u.userId), name: u.name, updatedAt: new Date() }
                        });
                    }
                }
                sendProgress(`${dev.name}: Selesai`, ((activeDevices.indexOf(dev) + 1) / activeDevices.length) * 100);
            } catch (devErr: any) {
                console.error(`[Sync Employee Error - ${dev.name}]`, devErr);
                sendProgress(`${dev.name}: GAGAL (${devErr.message || 'Koneksi Terputus'})`, ((activeDevices.indexOf(dev) + 1) / activeDevices.length) * 100);
            }
        }
        sendProgress('Sinkronisasi Pegawai Selesai!', 100);
    } catch (err: any) {
        sendProgress('ERROR KRITIS: ' + (err.message || 'Gagal sinkron pegawai'), 100);
    }
    res.end();
}); 

// Laporan Detail Harian per Kursi/Pegawai
app.get('/api/reports/detailed', async (req, res) => {
  const { employeeId, startDate, endDate } = req.query;
  try {
    const empId = parseInt(String(employeeId));
    const start = new Date(`${startDate}T00:00:00+07:00`);
    const end = new Date(`${endDate}T23:59:59+07:00`);
    
    // Gunakan formatter yang sama dengan honor/recap agar presisi
    const dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
    const timeFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });
    const dayNameFormatter = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', weekday: 'long' });

    const emp = await prisma.employee.findUnique({
      where: { id: empId },
      include: { employeepattern: { include: { shiftpattern: { include: { shiftpatternitem: { include: { timetable: true } } } } }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } }
    });
    if (!emp) return res.status(404).json({ error: 'Pegawai tidak ditemukan' });

    const extendedEnd = new Date(end.getTime() + 24 * 60 * 60 * 1000);
    const logs = await prisma.attendance.findMany({
      where: { 
        employeeId: empId,
        timestamp: { gte: start, lte: extendedEnd }
      },
      orderBy: { timestamp: 'asc' }
    });

    const hList = await prisma.holiday.findMany();

    const sysS = await prisma.systemsetting.findMany();
    const sMap = new Map(sysS.map(s => [s.key, s.value]));
    
    const rU = parseInt(String(sMap.get('rate_umum') || 25000));
    const rS = parseInt(String(sMap.get('rate_sertif') || 25000));
    const rA = parseInt(String(sMap.get('rate_asn') || 0));
    const rL = parseInt(String(sMap.get('rate_tidak_disiplin') || 10000));
    const pL = parseInt(sMap.get('penalty_late_minutes') || '5'); // Default 5
    const pE = parseInt(sMap.get('penalty_early_minutes') || '5'); // Default 5
    const vV = parseInt(String(sMap.get('voucher_nominal') || 0));

    const empCat = String(emp.category || (emp.isSertifikasi ? 'SERTIFIKASI' : 'UMUM')).toUpperCase();
    let rB = rU;
    if (empCat === 'ASN') rB = rA;
    else if (empCat === 'SERTIFIKASI') rB = rS;
    else rB = rU;

    const days = [];
    let dD = 0, nD = 0, tH = 0, tW = 0;

    let cd = new Date(start);
    while (cd <= end) {
      const dateStr = dateFormatter.format(cd);
      let tt: any = null;
      const dC = new Date(cd); dC.setHours(0,0,0,0);
      const cTs = dC.getTime();
      
      if (emp.employeepattern && emp.employeepattern.length > 0) {
        const ep = emp.employeepattern.find((p: any) => {
           const sTs = new Date(p.startDate).setHours(0,0,0,0);
           const eTs = p.endDate ? new Date(p.endDate).setHours(23,59,59,999) : Infinity;
           return cTs >= sTs && cTs <= eTs;
        });

        if (ep) {
          const dS = new Date(ep.startDate); dS.setHours(0,0,0,0);
          const diff = Math.round((cTs - dS.getTime()) / 86400000);
          if (diff >= 0) {
            const dayOffset = (dS.getDay() + 6) % 7;
            const dy = ((diff + dayOffset) % ep.shiftpattern.cycleDays) + 1;
            const ci = ep.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dy);
            if (ci?.timetable) tt = ci.timetable;
          }
        }
      }

      // CHECK HOLIDAY / EVENT berbasis rentang waktu pelaksanaan:
      // shift yang mulai di dalam rentang = dispensasi/libur penuh;
      // event yang mulai di tengah shift = dispensasi scan pulang.
      const holidayMatch = findShiftHoliday(
        hList,
        emp.role,
        emp.employeepattern[0]?.patternId,
        dateStr,
        tt,
      );
      let activeHoliday: any = null;
      let outDispensationRange: { start: number; end: number } | null = null;
      if (holidayMatch?.startsInRange) {
        activeHoliday = holidayMatch.holiday;
        if (activeHoliday.type === 'TUGAS_LUAR') {
          if (tt) {
            tW++;
            tH++;
            dD++;
            const ttp = emp.transportRate || rB;
            days.push({
              date: dateStr,
              status: 'HADIR (TUGAS LUAR)',
              isDispensasiOut: false,
              holidayName: activeHoliday.name,
              holidayType: activeHoliday.type || 'TUGAS_LUAR',
              timetable: tt ? { name: tt.name, jamMasuk: tt.jamMasuk, jamPulang: tt.jamPulang } : null,
              logs: { in: null, out: null },
              lateMinutes: 0,
              earlyMinutes: 0,
              ttpValue: ttp
            });
            cd.setDate(cd.getDate() + 1);
            continue;
          }
        } else {
          tt = null;
        }
      } else if (holidayMatch?.startsDuringShift) {
        activeHoliday = holidayMatch.holiday;
        outDispensationRange = holidayMatch.range;
      } else if (!tt) {
        // Tanpa jadwal hari itu: label event tetap ditampilkan bila
        // rentangnya menyentuh tanggal ini.
        const dayStart = Date.parse(`${dateStr}T00:00:00+07:00`);
        activeHoliday = hList.find((h: any) => {
          if (!holidayAffects(h, emp.role, emp.employeepattern[0]?.patternId)) return false;
          const range = holidayRange(h);
          return range.start < dayStart + 86400000 && range.end >= dayStart;
        }) || null;
      }

      const dLogs = logs.filter(l => dateFormatter.format(l.timestamp) === dateStr);
      let status = tt ? 'ALPA' : 'LIBUR';
      let lateM = 0;
      let earlyM = 0;
      let iLog: any = null;
      let oLog: any = null;
      let ttp = 0;
      let isDispensasiOut = false;

      if (tt) {
        tW++;
        const isO = tt.jamPulang < tt.jamMasuk;
        const [thM, tmM] = tt.jamMasuk.split(/[:.]/).map(Number);
        const [thP, tmP] = tt.jamPulang.split(/[:.]/).map(Number);

        iLog = dLogs.find(l => {
          const hStr = timeFormatter.format(l.timestamp);
          if (l.isManual) {
            const [lh, lm] = hStr.split(':').map(Number);
            const dM = Math.abs((lh * 60 + lm) - (thM * 60 + tmM));
            const dP = Math.abs((lh * 60 + lm) - (thP * 60 + tmP));
            return dM <= dP;
          }
          return hStr >= (tt.mulaiScanIn || '00:00') && hStr <= (tt.akhirScanIn || '23:59');
        });

        const targetOut = isO ? logs.filter(l => dateFormatter.format(l.timestamp) === dateFormatter.format(new Date(cd.getTime() + 86400000))) : dLogs;
        oLog = [...targetOut].reverse().find(l => {
          const hStr = timeFormatter.format(l.timestamp);
          if (l.isManual) {
            const [lh, lm] = hStr.split(':').map(Number);
            const dM = Math.abs((lh * 60 + lm) - (thM * 60 + tmM));
            const dP = Math.abs((lh * 60 + lm) - (thP * 60 + tmP));
            return dP < dM;
          }
          return hStr >= (tt.mulaiScanOut || '00:00') && hStr <= (tt.akhirScanOut || '23:59');
        });

        if (iLog || oLog) {
          status = 'HADIR';
          tH++;
          
          let isDisciplined = true;

          if (iLog && tt.jamMasuk) {
            const hStr = timeFormatter.format(iLog.timestamp);
            const [lh, lm] = hStr.split(':').map(Number);
            const diff = (lh * 60 + lm) - (thM * 60 + tmM);
            if (diff > 5) { // Threshold 5 mins from recap
              lateM = diff;
              isDisciplined = false;
            }
          } else if (!iLog && oLog && pL > 5) {
             isDisciplined = false; lateM = pL;
          }

          if (oLog && tt.jamPulang) {
             const hStr = timeFormatter.format(oLog.timestamp);
             const [lh, lm] = hStr.split(':').map(Number);
             const targetH = isO ? thP + 24 : thP;
             const actualH = isO ? lh + 24 : lh;
             const diff = (targetH * 60 + tmP) - (actualH * 60 + lm);
             if (outDispensationRange && new Date(oLog.timestamp).getTime() >= outDispensationRange.start) {
                earlyM = 0;
                isDispensasiOut = true;
             } else if (diff > 5) { // Threshold 5 mins from recap
                earlyM = diff;
                isDisciplined = false;
             }
          } else if (!oLog && iLog) {
             // Cek jika shift lintas hari (isO) & hari berikutnya adalah Hari Libur / Dispensasi untuk pegawai ini
             const nextDateStr = dateFormatter.format(new Date(cd.getTime() + 86400000));
             const nextHoliday = hList.find(h => dateFormatter.format(h.date) === nextDateStr);
             let isNextHolidayAffected = false;
             if (nextHoliday) {
                if (nextHoliday.isGlobal) isNextHolidayAffected = true;
                else {
                   const roles = (nextHoliday.affectedRoles || '').split(',').map(s => s.trim().toUpperCase());
                   const patterns = (nextHoliday.affectedPatterns || '').split(',').map(s => s.trim());
                   const currentPatternId = String(emp.employeepattern[0]?.patternId || '');
                   if (roles.includes(String(emp.role || '').toUpperCase()) || patterns.includes(currentPatternId)) {
                      isNextHolidayAffected = true;
                   }
                }
             }

             if (outDispensationRange || (isO && isNextHolidayAffected)) {
                earlyM = 0;
                isDispensasiOut = true;
             } else if (pE > 5) {
                isDisciplined = false; 
                earlyM = pE;
             }
          }

          if (isDisciplined) {
             dD++; ttp = rB;
          } else {
             nD++; ttp = rL;
          }
        }
      }

      days.push({
        date: dateStr,
        status,
        isDispensasiOut,
        holidayName: activeHoliday ? activeHoliday.name : null,
        holidayType: activeHoliday ? (activeHoliday.type || 'LIBUR') : null,
        timetable: tt ? { name: tt.name, jamMasuk: tt.jamMasuk, jamPulang: tt.jamPulang } : null,
        logs: { in: iLog?.timestamp || null, out: oLog?.timestamp || null },
        lateMinutes: lateM,
        earlyMinutes: earlyM,
        ttpValue: ttp
      });

      cd.setDate(cd.getDate() + 1);
    }

    const bruto = (dD * rB) + (nD * rL);
    
    // Transform days to flattened logs for ReportsPage compatibility
    const dailyLogs = days.map(d => {
      const dateObj = new Date(parse(d.date, 'yyyy-MM-dd', new Date()));
      const displayDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta' }).format(dateObj);
      
      let scanMasukStr = d.logs.in ? timeFormatter.format(new Date(d.logs.in)) : '-';
      let scanKeluarStr = d.logs.out ? timeFormatter.format(new Date(d.logs.out)) : '-';
      if (d.status === 'HADIR (TUGAS LUAR)' && d.timetable) {
         // Dispensasi penuh bebas finger: tampilkan jam terjadwalnya
         // agar jelas shift tetap terhitung, bukan scan fisik.
         scanMasukStr = `${d.timetable.jamMasuk} (DISPENSASI)`;
         scanKeluarStr = `${d.timetable.jamPulang} (DISPENSASI)`;
      } else if (!d.logs.out && d.earlyMinutes === 0 && d.logs.in && d.status === 'HADIR' && d.isDispensasiOut && d.timetable) {
         scanKeluarStr = `${d.timetable.jamPulang} (DISPENSASI)`;
      }

      return {
        tanggal: displayDate,
        hari: dayNameFormatter.format(dateObj),
        jamMasuk: d.timetable?.jamMasuk || null,
        jamPulang: d.timetable?.jamPulang || null,
        scanMasuk: scanMasukStr,
        scanKeluar: scanKeluarStr,
        terlambat: d.lateMinutes > 0 ? `${Math.floor(d.lateMinutes / 60)}j ${d.lateMinutes % 60}m` : null,
        plgCpt: d.earlyMinutes > 0 ? `${Math.floor(d.earlyMinutes / 60)}j ${d.earlyMinutes % 60}m` : null,
        lateMinutes: d.lateMinutes,
        earlyMinutes: d.earlyMinutes,
        ttpValue: d.ttpValue,
        status: d.status,
        holidayName: d.holidayName || null,
        holidayType: d.holidayType || null
      };
    });

    res.json({
      employee: { id: emp.id, name: emp.name, nip: emp.nip, role: emp.role },
      days, // Keep for EmployeeDashboard (original format)
      logs: dailyLogs, // For ReportsPage (flattened format)
      summary: {
        totalDays: tH,
        totalDaysInPeriod: tW,
        totalAmount: bruto,
        voucherNominal: vV,
        netto: Math.max(0, bruto - vV),
        disciplinedDays: dD,
        nonDisciplinedDays: nD,
        rateBruto: rB,
        rateLate: rL
      }
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Gagal mengambil laporan detail' });
  }
});

app.get('/api/reports/monthly', async (req, res) => {
  const { employeeId, month, year } = req.query;
  try {
    const m = parseInt(String(month)), y = parseInt(String(year));
    const start = new Date(y, m - 1, 1), end = endOfMonth(start);
    let employees = [];
    if (employeeId === 'all') {
      employees = await prisma.employee.findMany({ include: { employeepattern: { include: { shiftpattern: { include: { shiftpatternitem: { include: { timetable: true } } } } }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } } });
    } else {
      const emp = await prisma.employee.findUnique({ where: { id: parseInt(String(employeeId)) }, include: { employeepattern: { include: { shiftpattern: { include: { shiftpatternitem: { include: { timetable: true } } } } }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } } });
      if (emp) employees = [emp];
    }
    const sys = await prisma.systemsetting.findMany();
    const sMap = new Map(sys.map(s => [s.key, s.value]));
    const pL = parseInt(sMap.get('penalty_late_minutes') || '0');
    const pE = parseInt(sMap.get('penalty_early_minutes') || '0');
    const hList = await prisma.holiday.findMany();

    // --- OPTIMASI: satu query presensi untuk semua pegawai + pra-hitung ---
    // Sebelumnya: 1 query presensi PER pegawai, dan per hari per pegawai
    // seluruh log difilter ulang lewat toLocaleString + regex (ratusan ribu
    // pemanggilan Intl per request) sehingga halaman /recap memuat sangat lama.
    // Sekarang: log diproses sekali — kunci tanggal "lama" (getJktDateStr,
    // termasuk kuirk pra-Mei 2026) dan tanggal/jam Jakarta dihitung di muka,
    // lalu dikelompokkan per pegawai per tanggal. Rumus penilaian TIDAK
    // diubah, kecuali satu perbaikan bug di bawah (tandai PERBAIKAN).
    const jktFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const utcDate = (d: Date) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const toHM = (mins: number) => `${pad2(Math.floor(mins / 60))}:${pad2(mins % 60)}`;
    const hm = (t: string) => { const [h, mm] = t.split(/[:.]/).map(Number); return (h || 0) * 60 + (mm || 0); };

    const allLogs = await prisma.attendance.findMany({
      where: { timestamp: { gte: start, lte: new Date(end.getTime() + 86400000) } }
    });
    // logsByEmp: employeeId -> tanggalKunciLama -> log[] (dengan field pra-hitung)
    const logsByEmp = new Map<number, Map<string, any[]>>();
    for (const l of allLogs) {
      const ts = l.timestamp.getTime();
      const j = new Date(ts + 7 * 60 * 60 * 1000);
      const jktDate = utcDate(j);
      const jktMins = j.getUTCHours() * 60 + j.getUTCMinutes();
      const isOld = j.getUTCFullYear() < 2026 || (j.getUTCFullYear() === 2026 && j.getUTCMonth() + 1 < 5);
      const oldKey = isOld ? utcDate(l.timestamp) : jktDate;
      const rec = { ...l, _jktDate: jktDate, _jktTime: toHM(jktMins), _jktMins: jktMins,
                    _rawMins: l.timestamp.getUTCHours() * 60 + l.timestamp.getUTCMinutes() };
      if (!logsByEmp.has(l.employeeId)) logsByEmp.set(l.employeeId, new Map());
      const byDay = logsByEmp.get(l.employeeId)!;
      if (!byDay.has(oldKey)) byDay.set(oldKey, []);
      byDay.get(oldKey)!.push(rec);
    }

    const findBestLog = (logList: any[], startRange: string, endRange: string, targetDate: string, isEarliest: boolean) => {
      let best: any = null;
      for (const l of logList) {
        if (l._jktDate !== targetDate) continue;
        if (l._jktTime < startRange || l._jktTime > endRange) continue;
        if (!best) { best = l; continue; }
        if (isEarliest ? l.timestamp.getTime() < best.timestamp.getTime()
                       : l.timestamp.getTime() > best.timestamp.getTime()) best = l;
      }
      return best;
    };

    const results = [];
    for (const emp of employees) {
      const byDay = logsByEmp.get(emp.id) || new Map();
      let totalDays = 0, totalLate = 0, totalEarly = 0, totalWorkDays = 0, totalWorkDuration = 0;
      let cd = new Date(start);
      while (cd <= end) {
        const dateStr = jktFmt.format(cd);
        let tt: any = null;
        const dC = new Date(cd); dC.setHours(0, 0, 0, 0);
        const cTs = dC.getTime();
        const ep = emp.employeepattern?.find((p: any) => {
           const sTs = new Date(p.startDate).setHours(0, 0, 0, 0);
           const eTs = p.endDate ? new Date(p.endDate).setHours(23, 59, 59, 999) : Infinity;
           return cTs >= sTs && cTs <= eTs;
        });

        if (ep && ep.shiftpattern) {
          const dS = new Date(ep.startDate); dS.setHours(0, 0, 0, 0);
          const diff = Math.round((cTs - dS.getTime()) / 86400000);
          if (diff >= 0) {
            const dayOffset = (dS.getDay() + 6) % 7;
            const dy = ((diff + dayOffset) % ep.shiftpattern.cycleDays) + 1;
            const ci = ep.shiftpattern.shiftpatternitem.find((i: any) => i.dayNumber === dy);
            if (ci?.timetable) tt = ci.timetable;
          }
        }

        // CHECK HOLIDAY berbasis rentang waktu pelaksanaan
        const holidayMatch = findShiftHoliday(
          hList,
          emp.role,
          emp.employeepattern[0]?.patternId,
          dateStr,
          tt,
        );
        let outDispensationRange: { start: number; end: number } | null = null;
        if (holidayMatch?.startsInRange) {
          if (holidayMatch.holiday.type === 'TUGAS_LUAR') {
            if (tt) {
              totalWorkDays++;
              totalDays++;
            }
            cd.setDate(cd.getDate() + 1);
            continue;
          }
          tt = null;
        } else if (holidayMatch?.startsDuringShift) {
          outDispensationRange = holidayMatch.range;
        }

        if (tt) {
          totalWorkDays++;
          const isO = tt.jamPulang < tt.jamMasuk;
          const dayLogs = byDay.get(dateStr) || [];
          const iLog = findBestLog(dayLogs, tt.mulaiScanIn || '00:00', tt.akhirScanIn || '23:59', dateStr, true);

          const nextDayStr = jktFmt.format(new Date(cd.getTime() + 86400000));
          const outTargetStr = isO ? nextDayStr : dateStr;
          const targetOutLogs = byDay.get(outTargetStr) || [];
          // PERBAIKAN: sebelumnya findBestLog selalu mencocokkan tanggal hari
          // berjalan (dateStr), sehingga untuk shift malam (pulang keesokan
          // hari) oLog SELALU null — pegawai shift malam kena denda pulang
          // cepat 240 menit/hari dan durasinya tidak pernah terhitung.
          // Sekarang target tanggal pulang dipakai dengan benar.
          const oLog = findBestLog(targetOutLogs, tt.mulaiScanOut || '00:00', tt.akhirScanOut || '23:59', outTargetStr, false);

          if (iLog || oLog) {
            totalDays++;
            if (iLog) {
              const hTarget = hm(tt.jamMasuk);
              const diffRaw = Math.abs(iLog._rawMins - hTarget);
              const diffJkt = Math.abs(iLog._jktMins - hTarget);
              const bestMinutes = diffRaw < diffJkt ? iLog._rawMins : iLog._jktMins;
              const d1 = bestMinutes - hTarget;
              if (d1 > 0) totalLate += d1;
            } else if (oLog && pL > 0) totalLate += pL;

            if (oLog) {
              const hTarget = hm(tt.jamPulang);
              const hTargetA = isO ? hTarget + 24 : hTarget;
              const rawAdj = (isO && oLog.timestamp.getUTCHours() < 12) ? oLog._rawMins + 24 * 60 : oLog._rawMins;
              const jktHour = Math.floor(oLog._jktMins / 60);
              const jktAdj = (isO && jktHour < 12) ? oLog._jktMins + 24 * 60 : oLog._jktMins;
              const diffRaw = Math.abs(rawAdj - hTargetA);
              const diffJkt = Math.abs(jktAdj - hTargetA);
              const bestMinutes = diffRaw < diffJkt ? rawAdj : jktAdj;
              const d2 = hTargetA - bestMinutes;
              const outAfterEventStart = outDispensationRange
                && new Date(oLog.timestamp).getTime() >= outDispensationRange.start;
              if (d2 > 0 && !outAfterEventStart) totalEarly += d2;
            } else if (iLog && pE > 0 && !outDispensationRange) totalEarly += pE;

            if (iLog && oLog) {
              const dur = Math.round((new Date(oLog.timestamp).getTime() - new Date(iLog.timestamp).getTime()) / 60000);
              if (dur > 0) totalWorkDuration += dur;
            }
          }
        }
        cd.setDate(cd.getDate() + 1);
      }
      results.push({
        employeeId: emp.id,
        employeeName: emp.name,
        totalDays,
        totalLate,
        totalEarly,
        totalWorkDays,
        totalAbsent: Math.max(0, totalWorkDays - totalDays),
        totalWorkDuration,
        role: emp.role || 'GURU'
      });
    }
    res.json(results);
  } catch (error) { res.status(500).json({ error: 'Gagal ringkasan' }); }
});

app.get('/api/reports/progress', async (req, res) => {
  try {
    const year = parseInt(String(req.query.year)) || new Date().getFullYear();
    const startYear = new Date(year, 0, 1);
    const endYear = new Date(year, 11, 31, 23, 59, 59);

    const employees = await prisma.employee.findMany({ include: { employeepattern: { include: { shiftpattern: { include: { shiftpatternitem: { include: { timetable: true } } } } }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } } });
    const allLogs = await prisma.attendance.findMany({ where: { timestamp: { gte: startYear, lte: endYear } }, orderBy: { timestamp: 'asc' } });
    const hList = await prisma.holiday.findMany();

    const getJktDateStr = (date: Date) => {
      const d = new Date(date.getTime() + 7 * 60 * 60 * 1000);
      return `${d.getUTCFullYear()}-${(d.getUTCMonth()+1).toString().padStart(2,'0')}-${d.getUTCDate().toString().padStart(2,'0')}`;
    };

    const logsMap = new Map<string, any[]>();
    allLogs.forEach(l => {
      const dateStr = getJktDateStr(l.timestamp);
      const key = `${l.employeeId}_${dateStr}`;
      if (!logsMap.has(key)) logsMap.set(key, []);
      logsMap.get(key)!.push(l);
    });

    const monthlyProgress: any[] = [];
    const now = new Date();
    
    for (let m = 0; m < 12; m++) {
      const startMonth = new Date(year, m, 1);
      const endMonth = new Date(year, m + 1, 0); 
      let totalHadir = 0, totalTelat = 0, totalAlpa = 0;
      const employeeStats: any[] = [];

      if (startMonth > now) {
         monthlyProgress.push({ month: m + 1, monthName: startMonth.toLocaleString('id-ID', { month: 'long' }), totalHadir: 0, totalTelat: 0, totalAlpa: 0, employees: [] });
         continue;
      }

      for (const emp of employees) {
        let empHadir = 0, empTelat = 0, empAlpa = 0;
        let cd = new Date(startMonth);
        while (cd <= endMonth) {
          if (cd > now) break;

          const dateStr = getJktDateStr(cd);
          let tt: any = null; 
          const dC = new Date(cd); dC.setHours(0,0,0,0);
          const cTs = dC.getTime();
          const ep = emp.employeepattern?.find((p: any) => {
             const sTs = new Date(p.startDate).setHours(0,0,0,0);
             const eTs = p.endDate ? new Date(p.endDate).setHours(23,59,59,999) : Infinity;
             return cTs >= sTs && cTs <= eTs;
          });

          if (ep && ep.shiftpattern) {
            const dS = new Date(ep.startDate); dS.setHours(0,0,0,0);
            const diff = Math.round((cTs - dS.getTime()) / 86400000);
            if (diff >= 0) {
              const dayOffset = (dS.getDay() + 6) % 7;
              const dy = ((diff + dayOffset) % ep.shiftpattern.cycleDays) + 1;
              const ci = ep.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dy);
              if (ci?.timetable) tt = ci.timetable;
            }
          }

          const holidayMatch = findShiftHoliday(hList, emp.role, ep?.patternId, dateStr, tt);
          if (holidayMatch?.startsInRange) {
             if (holidayMatch.holiday.type === 'TUGAS_LUAR' && tt) {
                empHadir++;
                totalHadir++;
             }
             tt = null;
          }

          if (tt) {
             const dLogs = logsMap.get(`${emp.id}_${dateStr}`) || [];
             if (dLogs.length > 0) {
                empHadir++; totalHadir++;
                const iLog = dLogs[0];
                const iD = new Date(iLog.timestamp.getTime() + 7 * 60 * 60 * 1000);
                const iH = iD.getUTCHours();
                const iM = iD.getUTCMinutes();
                const [tH, tM] = tt.jamMasuk.split(/[:.]/).map(Number);
                const diffM = (iH * 60 + iM) - (tH * 60 + tM);
                if (diffM > 0) { empTelat++; totalTelat++; }
             } else {
                empAlpa++; totalAlpa++;
             }
          }
          cd.setDate(cd.getDate() + 1);
        }
        
        employeeStats.push({ id: emp.id, name: emp.name, role: emp.role, hadir: empHadir, telat: empTelat, alpa: empAlpa });
      }

      monthlyProgress.push({
         month: m + 1,
         monthName: startMonth.toLocaleString('id-ID', { month: 'long' }),
         totalHadir,
         totalTelat,
         totalAlpa,
         employees: employeeStats
      });
    }
    res.json(monthlyProgress);
  } catch (err) {
    res.status(500).json({ error: 'Gagal memuat progress' });
  }
});

app.get('/api/honor/recap', async (req, res) => {
  const { month, year } = req.query;
  const m = parseInt(String(month)), y = parseInt(String(year));
  const start = new Date(y, m - 1, 1), end = endOfMonth(start);
  const settings = await prisma.systemsetting.findMany();
  const sMap = new Map(settings.map(s => [s.key, s.value]));
  const rU = parseInt(String(sMap.get('rate_umum') || 25000));
  const rS = parseInt(String(sMap.get('rate_sertif') || 25000));
  const rA = parseInt(String(sMap.get('rate_asn') || 0));
  const rL = parseInt(String(sMap.get('rate_tidak_disiplin') || 10000));
  const vV = parseInt(String(sMap.get('voucher_nominal') || 30000));
  const pL = parseInt(sMap.get('penalty_late_minutes') || '0');
  const pE = parseInt(sMap.get('penalty_early_minutes') || '0');
  const employees = await prisma.employee.findMany({ include: { employeepattern: { include: { shiftpattern: { include: { shiftpatternitem: { include: { timetable: true } } } } }, orderBy: [{ startDate: 'desc' }, { id: 'desc' }] } } });
  
  const allLogs = await prisma.attendance.findMany({ 
    where: { 
      timestamp: { 
        gte: new Date(start.getTime() - 12 * 60 * 60 * 1000), 
        lte: new Date(end.getTime() + 12 * 60 * 60 * 1000) 
      } 
    } 
  });

  const hList = await prisma.holiday.findMany();

  // Pre-process logs into a Map for O(1) lookup
  const logsMap = new Map<string, any[]>();
  
  const getJktDateStr = (date: Date) => {
    const d = new Date(date.getTime() + 7 * 60 * 60 * 1000);
    const y = d.getUTCFullYear();
    const m = (d.getUTCMonth() + 1).toString().padStart(2, '0');
    const day = d.getUTCDate().toString().padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  allLogs.forEach(l => {
    const dateStr = getJktDateStr(l.timestamp);
    const key = `${l.employeeId}_${dateStr}`;
    if (!logsMap.has(key)) logsMap.set(key, []);
    logsMap.get(key)?.push(l);
  });

  const getJktTime = (date: Date) => {
    const d = new Date(date.getTime() + 7 * 60 * 60 * 1000);
    const h = d.getUTCHours().toString().padStart(2, '0');
    const m = d.getUTCMinutes().toString().padStart(2, '0');
    return `${h}:${m}`;
  };

  const results: any[] = [];
  for (const emp of employees) {
    let dD = 0, nD = 0, tH = 0, tW = 0;
    
    let cdLoop = new Date(start);
    while (cdLoop <= end) {
      const targetDateStr = `${cdLoop.getFullYear()}-${(cdLoop.getMonth()+1).toString().padStart(2,'0')}-${cdLoop.getDate().toString().padStart(2,'0')}`;
      const cd = new Date(cdLoop);
      
      let tt: any = null; 
      const dC = new Date(cd); dC.setHours(0,0,0,0);
      const cTs = dC.getTime();

      const ep = emp.employeepattern?.find((p: any) => {
         const sTs = new Date(p.startDate).setHours(0,0,0,0);
         const eTs = p.endDate ? new Date(p.endDate).setHours(23,59,59,999) : Infinity;
         return cTs >= sTs && cTs <= eTs;
      });

      if (ep && ep.shiftpattern) {
        const dS = new Date(ep.startDate);
        dS.setHours(0,0,0,0);
        const diffTime = cTs - dS.getTime();
        const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
        
        if (diffDays >= 0) {
          const dayOffset = (dS.getDay() + 6) % 7;
          const dayCycle = ((diffDays + dayOffset) % ep.shiftpattern.cycleDays) + 1;
          const ci = ep.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dayCycle);
          if (ci && ci.timetable) tt = ci.timetable;
        }
      }

      // CHECK HOLIDAY / EVENT berbasis rentang waktu pelaksanaan
      const holidayMatch = findShiftHoliday(
        hList,
        emp.role,
        emp.employeepattern[0]?.patternId,
        targetDateStr,
        tt,
      );
      let outDispensationRange: { start: number; end: number } | null = null;
      if (holidayMatch?.startsInRange) {
        if (holidayMatch.holiday.type === 'TUGAS_LUAR') {
          if (tt) {
            tW++;
            tH++;
            dD++;
          }
          cdLoop.setDate(cdLoop.getDate() + 1);
          continue;
        }
        tt = null;
      } else if (holidayMatch?.startsDuringShift) {
        outDispensationRange = holidayMatch.range;
      }

      if (tt) {
        tW++;
        const dayLogs = logsMap.get(`${emp.id}_${targetDateStr}`) || [];
        const isO = tt.jamPulang < tt.jamMasuk;
        
        const findBestLog = (logList: any[], startRange: string, endRange: string, isEarliest: boolean, targetD: string) => {
          const matches = logList.filter(l => {
            const hRaw = l.timestamp.getUTCHours().toString().padStart(2, '0');
            const mRaw = l.timestamp.getUTCMinutes().toString().padStart(2, '0');
            const timeRaw = `${hRaw}:${mRaw}`;
            
            const hJkt = new Date(l.timestamp.getTime() + 7 * 60 * 60 * 1000).getUTCHours().toString().padStart(2, '0');
            const mJkt = new Date(l.timestamp.getTime() + 7 * 60 * 60 * 1000).getUTCMinutes().toString().padStart(2, '0');
            const timeJkt = `${hJkt}:${mJkt}`;

          const d = new Date(l.timestamp.getTime() + 7 * 60 * 60 * 1000);
          const yyyyL = d.getUTCFullYear();
          const mmL = (d.getUTCMonth() + 1).toString().padStart(2, '0');
          const ddL = d.getUTCDate().toString().padStart(2, '0');
          const dateJkt = `${yyyyL}-${mmL}-${ddL}`;

          return dateJkt === targetD && (timeJkt >= startRange && timeJkt <= endRange);
          });

          if (matches.length === 0) return null;
          return matches.sort((a, b) => isEarliest ? a.timestamp.getTime() - b.timestamp.getTime() : b.timestamp.getTime() - a.timestamp.getTime())[0];
        };

        const iL = findBestLog(dayLogs, tt.mulaiScanIn || '00:00', tt.akhirScanIn || '23:59', true, targetDateStr);

        let targetOutLogs = dayLogs;
        let outTargetDStr = targetDateStr;
        if (isO) {
          const tomorrow = new Date(cd); tomorrow.setDate(tomorrow.getDate() + 1);
          outTargetDStr = `${tomorrow.getFullYear()}-${(tomorrow.getMonth()+1).toString().padStart(2,'0')}-${tomorrow.getDate().toString().padStart(2,'0')}`;
          targetOutLogs = logsMap.get(`${emp.id}_${outTargetDStr}`) || [];
        }

        const oL = findBestLog(targetOutLogs, tt.mulaiScanOut || '00:00', tt.akhirScanOut || '23:59', false, outTargetDStr);

        if (iL || oL) {
          tH++; let late = false, early = false;
          if (iL && tt.jamMasuk) {
            const hStr = getJktTime(iL.timestamp);
            const [hIdx1, mIdx1] = hStr.split(':').map(Number);
            const [h, m] = tt.jamMasuk.split(/[:.]/).map(Number);
            if ((hIdx1 * 60 + mIdx1) - (h * 60 + m) > 5) {
              late = true;
              console.log(`[DEBUG] LATE: ${emp.name} | Date: ${targetDateStr} | Scan: ${hStr} | Target: ${tt.jamMasuk}`);
            }
          } else if (!iL && oL) {
             late = true;
          }

          if (oL && tt.jamPulang) {
            const hStr = getJktTime(oL.timestamp);
            const [hIdx2, mIdx2] = hStr.split(':').map(Number);
            const [h, m] = tt.jamPulang.split(/[:.]/).map(Number); 
            const ha = isO ? h + 24 : h;
            let ah = hIdx2; if (isO) ah += 24;
            if (outDispensationRange && new Date(oL.timestamp).getTime() >= outDispensationRange.start) {
              early = false; // Pulang untuk mengikuti event
            } else if ((ha * 60 + m) - (ah * 60 + mIdx2) > 5) {
              early = true;
              console.log(`[DEBUG] EARLY: ${emp.name} | Date: ${targetDateStr} | Scan: ${hStr} | Target: ${tt.jamPulang}`);
            }
          } else if (!oL && iL) {
             // Jika baru scan masuk tapi belum scan pulang:
             let isNextHolidayDispensasi = false;
             if (isO) {
                const tomorrowHoliday = hList.find(h => {
                  const hd = new Date(h.date.getTime() + 7 * 60 * 60 * 1000);
                  const hStr = `${hd.getUTCFullYear()}-${(hd.getUTCMonth()+1).toString().padStart(2,'0')}-${hd.getUTCDate().toString().padStart(2,'0')}`;
                  return hStr === outTargetDStr;
                });
                if (tomorrowHoliday) {
                  if (tomorrowHoliday.isGlobal) isNextHolidayDispensasi = true;
                  else {
                    const roles = (tomorrowHoliday.affectedRoles || '').split(',').map(s => s.trim().toUpperCase());
                    const patterns = (tomorrowHoliday.affectedPatterns || '').split(',').map(s => s.trim());
                    const currentPatternId = String(emp.employeepattern[0]?.patternId || '');
                    if (roles.includes(String(emp.role || '').toUpperCase()) || patterns.includes(currentPatternId)) {
                      isNextHolidayDispensasi = true;
                    }
                  }
                }
             }

             if (outDispensationRange || isNextHolidayDispensasi) {
                early = false; // Auto dispensasi pulang
             } else {
                early = true;
             }
          }

          if (!late && !early) dD++; else nD++;
        }
      }
      cdLoop.setDate(cdLoop.getDate() + 1);
    }

    const empCat = String(emp.category || (emp.isSertifikasi ? 'SERTIFIKASI' : 'UMUM')).toUpperCase();
    let rB = rU;
    if (empCat === 'ASN') rB = rA;
    else if (empCat === 'SERTIFIKASI') rB = rS;
    else rB = rU;

    const bruto = (dD * rB) + (nD * rL);
    results.push({ 
      employeeId: emp.id, 
      employeeName: emp.name, 
      isSertifikasi: emp.isSertifikasi, 
      category: empCat,
      totalHadir: tH, 
      disciplinedDays: dD, 
      nonDisciplinedDays: nD, 
      totalAbsent: tW - tH, 
      totalWorkDays: tW, 
      bruto, 
      netto: Math.max(0, bruto - vV), 
      voucherNominal: vV,
      rateBruto: rB,
      rateLate: rL
    });
  }
  res.json({ 
    summary: { 
      totalNetto: results.reduce((acc, r) => acc + r.netto, 0),
      totalDisciplined: results.reduce((acc, r) => acc + r.disciplinedDays, 0),
      totalNonDisciplined: results.reduce((acc, r) => acc + r.nonDisciplinedDays, 0),
    },
    data: results 
  });
});

// Endpoint untuk mendapatkan daftar pegawai yang BELUM HADIR (Tidak ada log tap jari padahal ada jadwal)
app.get('/api/reports/absent', async (req, res) => {
  const { date } = req.query;
  try {
    const targetDate = date ? new Date(String(date)) : new Date();
    targetDate.setHours(0,0,0,0);
    
    const dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
    const dateStr = dateFormatter.format(targetDate);
    
    // 1. Ambil semua pegawai & pola shift-nya
    const employees = await prisma.employee.findMany({ 
      include: { 
        employeepattern: { 
          include: { 
            shiftpattern: { 
              include: { 
                shiftpatternitem: { include: { timetable: true } } 
              } 
            } 
          },
          orderBy: [{ startDate: 'desc' }, { id: 'desc' }] 
        } 
      } 
    });

    const yyyy = targetDate.getFullYear();
    const mm = (targetDate.getMonth() + 1).toString().padStart(2, '0');
    const dd = targetDate.getDate().toString().padStart(2, '0');
    const targetDateStr = `${yyyy}-${mm}-${dd}`;

    const startDate = new Date(targetDate);
    startDate.setHours(0,0,0,0);
    const endDate = new Date(targetDate);
    endDate.setHours(23,59,59,999);

    // Ambil dari H-1 sore sampai H+1 pagi untuk antisipasi timezone
    const logs = await prisma.attendance.findMany({
      where: {
        timestamp: {
          gte: new Date(startDate.getTime() - 12 * 60 * 60 * 1000),
          lte: new Date(endDate.getTime() + 12 * 60 * 60 * 1000)
        }
      }
    });

    const getJktDateStr = (d: Date) => {
      const jktD = new Date(d.getTime() + 7 * 60 * 60 * 1000);
      const y = jktD.getUTCFullYear();
      const m = (jktD.getUTCMonth() + 1).toString().padStart(2, '0');
      const day = jktD.getUTCDate().toString().padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    const hList = await prisma.holiday.findMany();
    const todayLogs = logs.filter(l => getJktDateStr(l.timestamp) === targetDateStr);
    const presentIds = new Set(todayLogs.map(l => l.employeeId));
    const absentList = [];

    for (const emp of employees) {
      // Jika sudah hadir, skip
      if (presentIds.has(emp.id)) continue;

      // 3. Cek apakah hari ini dia HARUSNYA masuk sesuai shift?
      let hasShiftToday = false;
      let todayTimetable: any = null;
      const ep = emp.employeepattern[0];

      if (ep && ep.shiftpattern?.startDate) {
        const dS = new Date(ep.shiftpattern.startDate); dS.setHours(0,0,0,0);
        const diff = Math.round((targetDate.getTime() - dS.getTime()) / 86400000);
        
        if (diff >= 0) {
          const dy = (diff % ep.shiftpattern.cycleDays) + 1;
          const ci = ep.shiftpattern.shiftpatternitem.find(i => i.dayNumber === dy);
          
          if (ci?.timetable) {
            // Cek apakah hari ini (Senin-Minggu) aktif di jadwal tersebut
            let dow = targetDate.getDay(); 
            if (dow === 0) dow = 7; // Sesuaikan Minggu = 7
            
            const validDays = (ci.timetable.days || "1,2,3,4,5,6,7").split(',').map(Number);
            if (validDays.includes(targetDate.getDay()) || validDays.includes(dow)) {
              hasShiftToday = true;
              todayTimetable = ci.timetable;
            }
          }
        }
      }

      // Pegawai yang shift-nya mulai di dalam rentang hari libur/dispensasi
      // tidak dianggap belum hadir.
      const holidayMatch = hasShiftToday
        ? findShiftHoliday(hList, emp.role, ep?.patternId, targetDateStr, todayTimetable)
        : null;

      // Jika punya jadwal tapi tidak ada log hadir
      if (hasShiftToday && !holidayMatch?.startsInRange) {
        absentList.push({
          id: emp.id,
          name: emp.name,
          role: emp.role || 'GURU'
        });
      }
    }

    res.json(absentList);
  } catch (error) {
    console.error("[Absent Report Error]", error);
    res.status(500).json({ error: 'Gagal mengambil data belum hadir' });
  }
});

app.delete('/api/attendance/bulk', async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'IDs harus berupa array' });

  try {
    const deleted = await prisma.attendance.deleteMany({
      where: {
        id: { in: ids.map(Number) }
      }
    });
    res.json({ success: true, count: deleted.count });
  } catch (err) {
    res.status(500).json({ error: 'Gagal menghapus log terpilih' });
  }
});

app.delete('/api/logs/purge', async (req, res) => {
  const { beforeDate } = req.query;
  if (!beforeDate) return res.status(400).json({ error: 'Tanggal batas diperlukan' });

  try {
    const deleted = await prisma.attendance.deleteMany({
      where: {
        timestamp: {
          lt: new Date(String(beforeDate))
        }
      }
    });
    res.json({ success: true, count: deleted.count });
  } catch (err) {
    res.status(500).json({ error: 'Gagal menghapus log lama' });
  }
});

// SETTINGS API
app.get('/api/settings', async (req, res) => res.json(await prisma.systemsetting.findMany()));
app.post('/api/settings', async (req, res) => {
  if (req.body.settings) {
    for (const s of req.body.settings) {
      await prisma.systemsetting.upsert({
        where: { key: s.key },
        update: { value: String(s.value), updatedAt: new Date() },
        create: { key: s.key, value: String(s.value), updatedAt: new Date() }
      });
    }
  }
  if (req.body.employeeCategories) {
    for (const [empIdStr, catStr] of Object.entries(req.body.employeeCategories)) {
      const empId = Number(empIdStr);
      const cat = String(catStr).toUpperCase();
      await prisma.employee.update({
        where: { id: empId },
        data: { 
          category: cat,
          isSertifikasi: cat === 'SERTIFIKASI'
        }
      }).catch((err) => {
        console.error(`[Update Category Error] ID ${empId}:`, err);
      });
    }
  } else if (req.body.sertifikasiIds) {
    await prisma.employee.updateMany({ data: { isSertifikasi: false, category: 'UMUM' } });
    if (req.body.sertifikasiIds.length > 0) {
      await prisma.employee.updateMany({ 
        where: { id: { in: req.body.sertifikasiIds.map(Number) } }, 
        data: { isSertifikasi: true, category: 'SERTIFIKASI' } 
      });
    }
  }
  res.json({ success: true });
});

app.get('/api/shift-patterns', async (req, res) => {
  const patterns = await prisma.shiftpattern.findMany({ orderBy: { name: 'asc' } });
  res.json(patterns);
});

// HOLIDAYS API
app.get('/api/holidays', async (req, res) => {
  const holidays = await prisma.holiday.findMany({ orderBy: { date: 'asc' } });
  res.json(holidays);
});

app.post('/api/holidays', async (req, res) => {
  const { id, name, date, startAt, endAt, isGlobal, affectedRoles, affectedCategories, affectedPatterns, type } = req.body;
  const hType = type || 'LIBUR';
  // Rentang pelaksanaan. Klien lama yang hanya mengirim tanggal
  // diperlakukan sebagai 00.00-23.59 Asia/Jakarta pada tanggal itu.
  const start = startAt ? new Date(startAt) : new Date(`${String(date).slice(0, 10)}T00:00:00+07:00`);
  const end = endAt ? new Date(endAt) : new Date(`${String(date).slice(0, 10)}T23:59:59+07:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    return res.status(400).json({ error: 'Rentang waktu hari libur tidak valid: waktu selesai harus sesudah waktu mulai.' });
  }
  const data = {
    name,
    date: new Date(jakartaDateStr(start)),
    startAt: start,
    endAt: end,
    isGlobal,
    affectedRoles,
    affectedCategories,
    affectedPatterns,
    type: hType,
  };
  if (id) {
    await prisma.holiday.update({ where: { id: Number(id) }, data });
  } else {
    await prisma.holiday.create({ data });
  }
  res.json({ success: true });
});

app.delete('/api/holidays/:id', async (req, res) => {
  await prisma.holiday.delete({ where: { id: Number(req.params.id) } });
  res.json({ success: true });
});

app.get('/api/settings/backup', async (req, res) => {
  try {
    const data = {
      employees: await prisma.employee.findMany(),
      attendances: await prisma.attendance.findMany(),
      categories: await prisma.category.findMany(),
      timetables: await prisma.timetable.findMany(),
      patterns: await prisma.shiftpattern.findMany(),
      patternItems: await prisma.shiftpatternitem.findMany(),
      employeePatterns: await prisma.employeepattern.findMany(),
      employeeShifts: await prisma.employeeshift.findMany(),
      devices: await prisma.device.findMany(),
      settings: await prisma.systemsetting.findMany(),
      holidays: await prisma.holiday.findMany(),
      shifts: await prisma.shift.findMany(),
      shiftGroups: await prisma.shiftgroup.findMany(),
      masterSchedules: await prisma.masterschedule.findMany(),
      honors: await prisma.honor.findMany()
    };
    res.json(data);
  } catch (error) { res.status(500).json({ error: 'Gagal backup' }); }
});

app.post('/api/settings/restore', upload.single('backup'), async (req: any, res: any) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  try {
    const data = JSON.parse(fs.readFileSync(req.file.path, 'utf8'));
    // Perpanjang timeout transaksi ke 30 detik
    await prisma.$transaction(async (tx) => {
      // URUTAN PENGHAPUSAN (Dari yang punya FK ke yang tidak punya)
      await tx.attendance.deleteMany();
      await tx.honor.deleteMany();
      await tx.employeepattern.deleteMany();
      await tx.employeeshift.deleteMany();
      await tx.shiftpatternitem.deleteMany();
      await tx.shiftpattern.deleteMany();
      await tx.timetable.deleteMany();
      await tx.category.deleteMany();
      await tx.shift.deleteMany();
      await tx.shiftgroup.deleteMany();
      await tx.masterschedule.deleteMany();
      await tx.employee.deleteMany();
      await tx.device.deleteMany();
      await tx.systemsetting.deleteMany();
      await tx.holiday.deleteMany();

      // URUTAN PENGISIAN (Dari yang tidak punya FK ke yang punya)
      if (data.masterSchedules) await tx.masterschedule.createMany({ 
        data: data.masterSchedules.map((ms: any) => ({ ...ms, startDate: ms.startDate ? new Date(ms.startDate) : null, endDate: ms.endDate ? new Date(ms.endDate) : null, createdAt: new Date(ms.createdAt) })) 
      });
      if (data.shiftGroups) await tx.shiftgroup.createMany({ data: data.shiftGroups.map((sg: any) => ({ ...sg, createdAt: new Date(sg.createdAt) })) });
      if (data.shifts) await tx.shift.createMany({ data: data.shifts.map((s: any) => ({ ...s, createdAt: new Date(s.createdAt), updatedAt: new Date(s.updatedAt) })) });
      
      if (data.employees) await tx.employee.createMany({ 
        data: data.employees.map((e: any) => ({ ...e, createdAt: new Date(e.createdAt), updatedAt: new Date(e.updatedAt) })) 
      });
      if (data.categories) await tx.category.createMany({ data: data.categories.map((c: any) => ({ ...c, createdAt: new Date(c.createdAt) })) });
      if (data.timetables) await tx.timetable.createMany({ data: data.timetables.map((t: any) => ({ ...t, createdAt: new Date(t.createdAt) })) });
      if (data.patterns) await tx.shiftpattern.createMany({ data: data.patterns.map((p: any) => ({ ...p, createdAt: new Date(p.createdAt), startDate: p.startDate ? new Date(p.startDate) : null })) });
      if (data.patternItems) await tx.shiftpatternitem.createMany({ data: data.patternItems });
      if (data.employeePatterns) await tx.employeepattern.createMany({ data: data.employeePatterns.map((ep: any) => ({ ...ep, startDate: new Date(ep.startDate) })) });
      if (data.employeeShifts) await tx.employeeshift.createMany({ data: data.employeeShifts });
      if (data.attendances) await tx.attendance.createMany({ data: data.attendances.map((a: any) => ({ ...a, timestamp: new Date(a.timestamp) })) });
      if (data.devices) await tx.device.createMany({ data: data.devices.map((d: any) => ({ ...d, lastSync: d.lastSync ? new Date(d.lastSync) : null })) });
      if (data.settings) await tx.systemsetting.createMany({ data: data.settings.map((s: any) => ({ ...s, updatedAt: new Date(s.updatedAt) })) });
      if (data.holidays) await tx.holiday.createMany({ data: data.holidays.map((h: any) => ({ ...h, date: new Date(h.date), startAt: h.startAt ? new Date(h.startAt) : null, endAt: h.endAt ? new Date(h.endAt) : null, createdAt: new Date(h.createdAt) })) });
      if (data.honors) await tx.honor.createMany({ data: data.honors.map((ho: any) => ({ ...ho, createdAt: new Date(ho.createdAt) })) });
    }, {
      timeout: 30000 // 30 Detik
    });
    fs.unlinkSync(req.file.path);
    res.json({ success: true });
  } catch (error) { 
    console.error('Restore Error:', error);
    if (req.file) fs.unlinkSync(req.file.path);
    res.status(500).json({ error: 'Gagal restore' }); 
  }
});

// --- SERVE FRONTEND (Untuk Produksi/Docker) ---
const clientDistPath = path.resolve(__dirname, '../../client/dist');
app.use(express.static(clientDistPath));

// Middleware cadangan untuk menangani Refresh di SPA (Single Page Application)
// Tanpa menggunakan simbol bintang (*) agar kompatibel dengan Express 5
app.use((req, res) => {
  // Jika request dimulai dengan /api atau meminta file statis yang harusnya ada (js, manifest), jangan kirim index.html
  if (req.path.startsWith('/api') || req.path.endsWith('.js') || req.path.endsWith('.webmanifest') || req.path.endsWith('.png')) {
    return res.status(404).json({ error: 'File or route not found' });
  }
  res.sendFile(path.join(clientDistPath, 'index.html'));
});

app.listen(Number(port), '0.0.0.0', () => {
  console.log(`🚀 Server ready at http://0.0.0.0:${port}`);
});

// --- AUTO SYNC BACKGROUND TASK (EVERY 5 MINUTES) ---
const initAutoSync = () => {
  const syncInterval = 5 * 60 * 1000; // 5 Menit

  setTimeout(() => {
    console.log(`[AutoSync] Initializing background sync scheduler (Every ${syncInterval / 60000} mins)...`);
    
    // Jalankan pertama kali saat server start (setelah delay 10 detik)
    runSyncAll();

    // Kemudian jalankan rutin setiap 5 menit
    setInterval(async () => {
      console.log(`[AutoSync] Starting automatic synchronization: ${new Date().toLocaleString()}...`);
      await runSyncAll();
    }, syncInterval);
  }, 10000);
};
initAutoSync();
