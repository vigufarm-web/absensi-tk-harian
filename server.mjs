import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import QRCode from 'qrcode';
import { adjacentDay, duplicatePeopleSql, duplicatePersonWarning, locationStatus, nextScan, periodFor, positionKey,
  saveScanDeviceSql, scanActivitySql, securityScanPlan, THREE_HOURS, todayAttendance, todayAttendanceSql, validDeviceId, validPoint,
  withScanActivity, workDate } from './cloudflare/rules.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const divisionNames = ['Pisang', 'Padi', 'Infra', 'GIS', 'Kantor & Gudang', 'Keamanan', 'Alat Berat & Kendaraan', 'Lainnya'];
const cookieAge = 8 * 60 * 60;
const sha = value => createHash('sha256').update(value).digest();
const same = (a, b) => timingSafeEqual(sha(a), sha(b));
const newToken = () => randomBytes(24).toString('base64url');
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const cardPattern = /^TKH1:[A-Za-z0-9_-]{32}$/;
const photoPrefix = 'data:image/jpeg;base64,';
const csvCell = value => {
  const text = String(value ?? '');
  const safe = /^[\s\u0000-\u001f]*[=+\-@]/.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
};

function problem(status, message) { throw Object.assign(new Error(message), { status }); }

function shortText(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    problem(400, `${label} wajib diisi dan maksimal ${max} karakter.`);
  return value.trim();
}

function checkDivision(value) {
  if (!divisionNames.includes(value)) problem(400, 'Pilih divisi yang tersedia.');
  return value;
}

function jpeg(value) {
  if (typeof value !== 'string' || !value.startsWith(photoPrefix)) problem(400, 'Ambil foto dari kamera HP.');
  const encoded = value.slice(photoPrefix.length);
  if (encoded.length > 540_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) problem(400, 'Foto tidak valid atau terlalu besar.');
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.length < 4 || buffer[0] !== 255 || buffer[1] !== 216 || buffer.at(-2) !== 255 || buffer.at(-1) !== 217)
    problem(400, 'Foto tidak terbaca. Ambil ulang.');
  return buffer;
}

function parseDate(date) {
  if (!datePattern.test(date ?? '') || !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date) problem(400, 'Tanggal tidak valid.');
  return date;
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function body(req) {
  if (!String(req.headers['content-type']).toLowerCase().startsWith('application/json'))
    problem(415, 'Format permintaan tidak didukung.');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 570_000) problem(413, 'Ukuran permintaan terlalu besar.');
    chunks.push(chunk);
  }
  try {
    const object = JSON.parse(Buffer.concat(chunks));
    if (!object || typeof object !== 'object' || Array.isArray(object)) throw Error();
    return object;
  } catch { problem(400, 'Permintaan tidak terbaca.'); }
}

const schema = `
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, division TEXT NOT NULL, photo BLOB NOT NULL,
    bank TEXT, registered_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending','active','inactive','returned')),
    note TEXT, card TEXT UNIQUE, pin_salt TEXT, pin_hash TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS attendance (
    person_id INTEGER NOT NULL REFERENCES people(id), day TEXT NOT NULL,
    in_at INTEGER NOT NULL, out_at INTEGER,
    PRIMARY KEY(person_id,day)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS attendance_day ON attendance(day);
  CREATE TABLE IF NOT EXISTS office (
    slot INTEGER PRIMARY KEY CHECK(slot=1), lat REAL NOT NULL, lng REAL NOT NULL, radius REAL NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS corrections (
    id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL, day TEXT NOT NULL,
    previous_out INTEGER, new_out INTEGER NOT NULL, reason TEXT NOT NULL,
    actor TEXT NOT NULL, time INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT;
`;

const typeByExt = { html:'text/html; charset=utf-8', css:'text/css; charset=utf-8',
  js:'text/javascript; charset=utf-8', mjs:'text/javascript; charset=utf-8', png:'image/png', svg:'image/svg+xml' };
const staticFiles = new Map([
  ['/', 'public/index.html'], ['/admin', 'public/index.html'],
  ['/vigu-logo.png','public/vigu-logo.png'],
  ['/style.css', 'public/style.css'], ['/app.js', 'public/app.js'], ['/admin.js', 'public/admin.js'],
  ['/cloud.js', 'public/cloud.js'], ['/cloud-config.js', 'public/cloud-config.js'],
  ['/period-controls.js','public/period-controls.js'], ['/period-rules.js','cloudflare/rules.mjs'],
  ['/report-export.js','public/report-export.js'],
  ['/qrcode-library.js','node_modules/qrcode-generator/dist/qrcode.mjs'],
  ['/vendor/exceljs.min.js','node_modules/exceljs/dist/exceljs.min.js'],
  ['/vendor/jspdf.umd.min.js','node_modules/jspdf/dist/jspdf.umd.min.js'],
  ['/vendor/jspdf.plugin.autotable.min.js','node_modules/jspdf-autotable/dist/jspdf.plugin.autotable.min.js'],
  ['/vendor/jsQR.js', 'node_modules/jsqr/dist/jsQR.js'],
  ['/vendor/leaflet.js', 'node_modules/leaflet/dist/leaflet.js'],
  ['/vendor/leaflet.css', 'node_modules/leaflet/dist/leaflet.css'],
  ...['layers.png','layers-2x.png','marker-icon.png','marker-icon-2x.png','marker-shadow.png']
    .map(file => [`/vendor/images/${file}`, `node_modules/leaflet/dist/images/${file}`])
]);

const publicPerson = p => ({ name:p.name, division:p.division, code: `VIG-${String(p.id).padStart(6,'0')}` });
const rowView = r => ({ day:r.day, inAt:r.in_at, outAt:r.out_at, complete:r.out_at != null });

export function buildServer({ dbFile, adminPassword, origin, now = Date.now }) {
  if (typeof adminPassword !== 'string' || adminPassword.length < 12)
    throw Error('Isi ADMIN_PASSWORD dengan minimal 12 karakter.');
  const db = new DatabaseSync(dbFile);
  db.exec(schema);
  db.exec(readFileSync(new URL('./cloudflare/migrations/0002_scan_activity.sql',import.meta.url),'utf8'));
  if (!db.prepare('PRAGMA table_info(attendance)').all().some(column=>column.name==='night_shift')) {
    db.exec(readFileSync(new URL('./cloudflare/migrations/0003_night_shift.sql',import.meta.url),'utf8'));
  }
  const limit = new Map();
  const tokenFor = req => (req.headers.cookie ?? '').match(/(?:^|;\s*)tkh_session=([A-Za-z0-9_-]{32})(?:;|$)/)?.[1];
  const cookie = (token, age) =>
    `tkh_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${origin?.startsWith('https:') ? '; Secure' : ''}`;
  const enforceLimit = (key, max, window) => {
    const time = now();
    if (limit.size > 2000) for (const [k, v] of limit) if (v.until <= time) limit.delete(k);
    let counter = limit.get(key);
    if (!counter || counter.until <= time) {
      if (limit.size >= 20_000 && !counter) problem(503, 'Layanan sibuk. Coba lagi beberapa saat.');
      limit.set(key, counter = { count:0, until:time + window });
    }
    if (++counter.count > max) problem(429, 'Terlalu banyak percobaan. Coba lagi nanti.');
  };
  const userForCard = value => {
    const p = typeof value === 'string' && cardPattern.test(value) &&
      db.prepare("SELECT id,name,division,card FROM people WHERE card=? AND status='active'").get(value);
    if (!p) problem(404, 'QR tidak aktif atau tidak dikenali. Periksa name tag.');
    return p;
  };
  const office = () => db.prepare('SELECT lat,lng,radius FROM office WHERE slot=1').get();
  const getPerson = id => {
    const p = db.prepare('SELECT id,name,division,bank,status,card,length(photo)>0 AS has_photo FROM people WHERE id=?').get(id);
    if (!p) problem(404, 'Karyawan tidak ditemukan.');
    return p;
  };
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };

  function scan(payload) {
    const time = now();
    return tx(() => {
      const person = userForCard(payload.card);
      const location = locationStatus(office(), payload.position, time);
      const messages = { unconfigured:'Area absensi belum ditetapkan admin.',
        stale:'Posisi belum terbaca. Absensi wajib di area kantor. Aktifkan lokasi, lalu coba lagi.',
        outside:'Absensi wajib di area kantor.',
        uncertain:'Absensi wajib di area kantor. Dekati bagian tengah area atau coba dari tempat yang lebih terbuka.' };
      if (location !== 'inside') problem(422, messages[location]);
      const today=workDate(time), yesterday=adjacentDay(today,-1);
      const read=db.prepare('SELECT * FROM attendance WHERE person_id=? AND day=?');
      const current=read.get(person.id,today);
      const {photo}=db.prepare('SELECT photo FROM people WHERE id=?').get(person.id);
      const identity={...publicPerson(person),photo:photo.length ? photoPrefix+Buffer.from(photo).toString('base64') : ''};
      let plan={};
      if (person.division==='Keamanan') {
        const prior=read.get(person.id,yesterday);
        plan=securityScanPlan(time,today,current,prior?.night_shift?prior:undefined,payload);
      } else if (payload.shiftChoice!==undefined) {
        problem(409,'Pilihan shift malam hanya untuk divisi Keamanan. Muat ulang halaman lalu scan lagi.');
      }
      if (plan.action==='expired') problem(409,'Pilihan shift kedaluwarsa. Scan ulang.');
      if (plan.action==='ask-night') return {...identity,action:'ask-night',shiftDay:today};
      const row=plan.row??plan.previous??current;
      const day=row?.day??today;
      const action=plan.action??nextScan(row && rowView(row),time);
      if (action === 'in') {
        db.prepare('INSERT INTO attendance(person_id,day,in_at,night_shift) VALUES(?,?,?,?)')
          .run(person.id,day,time,Number(Boolean(plan.nightShift)));
      }
      if (action === 'out') db.prepare('UPDATE attendance SET out_at=? WHERE person_id=? AND day=?').run(time,person.id,day);
      if ((action==='in'||action==='out') && validDeviceId(payload.deviceId)) {
        const device=sha('device:'+payload.deviceId).toString('hex');
        const gps=sha(adminPassword+':gps:'+positionKey(payload.position)).toString('hex');
        db.prepare(saveScanDeviceSql()).run(device,person.id,person.id);
        db.prepare('INSERT INTO attendance_scans(person_id,day,phase,device_key,gps_key) VALUES(?,?,?,?,?)')
          .run(person.id,day,action,device,gps);
      }
      const outAt=action==='out'?time:row?.out_at??null;
      return {...identity,day,action,shiftDay:today,nightShift:Boolean(row?.night_shift??plan.nightShift),inAt:row?.in_at??time,
        outAt, complete:outAt!==null, earliest:(row?.in_at ?? time) + THREE_HOURS };
    });
  }

  function report(from, to) {
    if (to < from || (Date.parse(to) - Date.parse(from)) / 86_400_000 > 92)
      problem(400, 'Gunakan rentang tanggal maksimal 93 hari.');
    const rows=db.prepare(`SELECT a.day,a.in_at,a.out_at,p.name,p.division,p.id,
        (SELECT max(c.id) FROM corrections c WHERE c.person_id=a.person_id AND c.day=a.day) AS correction
      FROM attendance a JOIN people p ON p.id=a.person_id
      WHERE a.day BETWEEN ? AND ? ORDER BY a.day DESC,p.name COLLATE NOCASE,p.id LIMIT 20001`)
      .all(from,to).map(row => ({ ...publicPerson(row), id:row.id, ...rowView(row), corrected:!!row.correction }));
    return withScanActivity(rows,rows.length?db.prepare(scanActivitySql).all(from,to):[]);
  }

  const server = createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy','camera=(self), geolocation=(self), microphone=()');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.tile.openstreetmap.org; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (origin?.startsWith('https:')) res.setHeader('Strict-Transport-Security','max-age=31536000');
    try {
      const url = new URL(req.url,'http://local');
      const path = url.pathname, method = req.method;
      const ip = req.socket.remoteAddress ?? 'local';
      const incomingOrigin = req.headers.origin;
      const allowedOrigin = origin ?? `http://${req.headers.host}`;
      if (method === 'POST' && incomingOrigin !== allowedOrigin)
        problem(403, 'Buka aplikasi dari alamat resminya.');
      if (method === 'GET' && staticFiles.has(path)) {
        const target = join(root,staticFiles.get(path));
        const info = await stat(target);
        res.writeHead(200,{ 'Content-Type':typeByExt[target.split('.').at(-1)], 'Content-Length':info.size });
        createReadStream(target).pipe(res);
        return;
      }
      if (method === 'GET' && path === '/api/public') return json(res,200,{ divisions:divisionNames });
      if (method === 'POST' && path === '/api/attendance') {
        enforceLimit(`scan:${ip}`,240,60_000);
        return json(res,200,scan(await body(req)));
      }
      if (method === 'POST' && path === '/api/check') {
        enforceLimit(`check:${ip}`,150,60_000);
        const input = await body(req);
        const p = userForCard(input.card);
        const today=workDate(now());
        const row=db.prepare(todayAttendanceSql+' WHERE p.id=?')
          .get(adjacentDay(today,-1),Date.parse(today+'T00:00:00+07:00'),today,p.id);
        return json(res,200,todayAttendance(p.name,today,row));
      }
      if (method === 'POST' && path === '/api/admin/login') {
        enforceLimit(`login:${ip}`,12,300_000);
        const input = await body(req);
        if (typeof input.password !== 'string' || !same(input.password,adminPassword)) problem(403,'Kata sandi salah.');
        const token = newToken();
        db.prepare('DELETE FROM sessions WHERE expires<?').run(now());
        db.prepare('INSERT INTO sessions(token,expires) VALUES(?,?)').run(sha(token).toString('hex'),now()+cookieAge*1000);
        limit.delete(`login:${ip}`);
        res.setHeader('Set-Cookie',cookie(token,cookieAge));
        return json(res,200,{ ok:true });
      }
      if (!path.startsWith('/api/admin/')) problem(404,'Halaman tidak ditemukan.');
      const token = tokenFor(req);
      const session = token && sha(token).toString('hex');
      if (!session || !db.prepare('SELECT token FROM sessions WHERE token=? AND expires>?').get(session,now()))
        problem(401,'Masuk sebagai admin.');
      if (method === 'POST' && path === '/api/admin/register') {
        enforceLimit(`register:${ip}`,120,600_000);
        const p = await body(req);
        const name = shortText(p.name,100,'Nama');
        const division = checkDivision(p.division);
        const image = p.type==='daily' ? Buffer.alloc(0) : jpeg(p.photo);
        const id = tx(() => {
          const existing = db.prepare("SELECT id FROM people WHERE status='pending' AND name=? COLLATE NOCASE AND division=? AND photo=?")
            .get(name,division,image);
          return existing?.id ?? Number(db.prepare('INSERT INTO people(name,division,photo,registered_at) VALUES(?,?,?,?)')
            .run(name,division,image,now()).lastInsertRowid);
        });
        return json(res,201,{ id, registration:`DFT-${String(id).padStart(6,'0')}`, status:'pending' });
      }
      if (method === 'GET' && path === '/api/admin/state') {
        const people = db.prepare('SELECT id,name,division,bank,status,note,registered_at,length(photo)>0 AS has_photo FROM people ORDER BY id DESC').all();
        return json(res,200,{ people:people.map(p=>({...p,...publicPerson(p)})), office:office() ?? null,
          today:workDate(now()), period:periodFor(workDate(now())), divisions:divisionNames, dailyRegistration:true });
      }
      if (method === 'POST' && path === '/api/admin/logout') {
        await body(req);
        db.prepare('DELETE FROM sessions WHERE token=?').run(session);
        res.setHeader('Set-Cookie',cookie('',0));
        return json(res,200,{ ok:true });
      }
      if (method === 'POST' && path === '/api/admin/office') {
        const {lat,lng,radius} = await body(req);
        if (!validPoint(lat,lng) || !Number.isFinite(radius) || radius < 10 || radius > 2000)
          problem(400,'Pilih titik peta dan isi radius 10–2.000 meter.');
        db.prepare('INSERT INTO office VALUES(1,?,?,?) ON CONFLICT(slot) DO UPDATE SET lat=excluded.lat,lng=excluded.lng,radius=excluded.radius')
          .run(lat,lng,radius);
        return json(res,200,{ ok:true, office:office() });
      }
      const personRoute = path.match(/^\/api\/admin\/person\/(\d+)\/(photo|edit|nametag|rotate|deactivate)$/);
      if (personRoute) {
        const id = Number(personRoute[1]), action = personRoute[2];
        const person = getPerson(id);
        if (method === 'GET' && action === 'photo') {
          const {photo} = db.prepare('SELECT photo FROM people WHERE id=?').get(id);
          res.writeHead(200,{ 'Content-Type':'image/jpeg' });
          return res.end(photo);
        }
        if (method === 'GET' && action === 'nametag') {
          if (person.status !== 'active') problem(409,'Name tag hanya tersedia untuk karyawan aktif.');
          return json(res,200,{ ...publicPerson(person), has_photo:person.has_photo,
            qr:await QRCode.toDataURL(person.card,{ width:320,margin:4 }) });
        }
        if (method === 'POST' && action === 'deactivate') {
          await body(req);
          const result=db.prepare("UPDATE people SET status='inactive',card=NULL,pin_salt=NULL,pin_hash=NULL WHERE id=? AND status<>'inactive'").run(id);
          if (!result.changes) problem(409,'Karyawan sudah diarsipkan.');
          return json(res,200,{ ok:true });
        }
        if (method === 'POST' && action === 'rotate') {
          await body(req);
          if (person.status !== 'active') problem(409,'Aktifkan karyawan dahulu.');
          db.prepare('UPDATE people SET card=?,pin_salt=NULL,pin_hash=NULL WHERE id=?').run('TKH1:'+newToken(),id);
          return json(res,200,{ok:true});
        }
        if (method === 'POST' && action === 'edit') {
          const input = await body(req);
          const name = shortText(input.name,100,'Nama'), division = checkDivision(input.division);
          const bank = typeof input.bank === 'string' ? input.bank.trim().replace(/[ -]/g,'') : '';
          if ((bank || (person.has_photo && (input.mode === 'approve' || person.status === 'active'))) && !/^\d{5,30}$/.test(bank))
            problem(400,'Isi nomor rekening dengan 5–30 angka.');
          const note = String(input.note ?? '').trim().slice(0,300);
          tx(() => {
            if (!['approve','return','save'].includes(input.mode)) problem(400,'Tindakan tidak valid.');
            const current = getPerson(id);
            if (input.mode === 'return' && (current.status === 'active' || !note))
              problem(409,'Kembalikan pendaftaran yang belum aktif dengan catatan.');
            if (input.mode === 'approve' && current.status === 'active') problem(409,'Pendaftaran ini sudah disetujui.');
            if (input.mode !== 'return' && input.reviewed !== true) {
              const warning=duplicatePersonWarning(db.prepare(duplicatePeopleSql).get(name,bank,id));
              if (warning) problem(409,warning);
            }
            if (input.mode === 'approve') {
              db.prepare("UPDATE people SET name=?,division=?,bank=?,note=?,status='active',card=?,pin_salt=NULL,pin_hash=NULL WHERE id=?")
                .run(name,division,bank,note,'TKH1:'+newToken(),id);
              return;
            }
            db.prepare('UPDATE people SET name=?,division=?,bank=?,note=?,status=? WHERE id=?')
              .run(name,division,bank,note,input.mode === 'return' ? 'returned' : current.status,id);
          });
          return json(res,200,{ok:true});
        }
      }
      if (method === 'GET' && ['/api/admin/report','/api/admin/attendance.csv'].includes(path)) {
        const from = parseDate(url.searchParams.get('from')), to = parseDate(url.searchParams.get('to'));
        const rows = report(from,to);
        if (rows.length > 20_000) problem(422,'Terlalu banyak catatan. Pilih rentang yang lebih pendek.');
        if (path.endsWith('.csv')) {
          const h = new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
          const lines = [['Kode','Nama','Divisi','Tanggal','Masuk WIB','Keluar WIB','Status'],
            ...rows.map(r=>[r.code,r.name,r.division,r.day,h.format(r.inAt),r.outAt && h.format(r.outAt),
              r.complete ? (r.corrected ? 'Lengkap · koreksi admin' : 'Lengkap') : 'Belum lengkap'])];
          res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="absensi-${from}-${to}.csv"`});
          return res.end('\uFEFF' + lines.map(line=>line.map(csvCell).join(',')).join('\r\n'));
        }
        return json(res,200,{rows,today:workDate(now())});
      }
      if (method === 'POST' && path === '/api/admin/correction') {
        const input=await body(req);
        const id=Number(input.id), day=parseDate(input.day);
        const reason=shortText(input.reason,300,'Alasan koreksi');
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time ?? '')) problem(400,'Jam keluar tidak valid.');
        const outDay=input.outDay===undefined?day:parseDate(input.outDay);
        if (outDay!==day && outDay!==adjacentDay(day,1)) problem(400,'Tanggal keluar harus sama atau satu hari setelah masuk.');
        const out=Date.parse(`${outDay}T${input.time}:00+07:00`);
        tx(() => {
          const record=db.prepare('SELECT * FROM attendance WHERE person_id=? AND day=?').get(id,day);
          if (!record || record.out_at != null) problem(409,'Koreksi hanya untuk hari yang belum lengkap.');
          if (out < record.in_at+THREE_HOURS || out > now()) problem(400,'Jam keluar harus minimal tiga jam setelah masuk dan tidak boleh di masa depan.');
          const next=db.prepare('SELECT in_at FROM attendance WHERE person_id=? AND day=?').get(id,adjacentDay(day,1));
          if (next && out>next.in_at) problem(409,'Jam keluar melewati jam masuk shift berikutnya.');
          db.prepare('UPDATE attendance SET out_at=? WHERE person_id=? AND day=?').run(out,id,day);
          db.prepare('INSERT INTO corrections(person_id,day,previous_out,new_out,reason,actor,time) VALUES(?,?,?,?,?,?,?)')
            .run(id,day,record.out_at,out,reason,'Admin',now());
        });
        return json(res,200,{ok:true});
      }
      problem(404,'Halaman tidak ditemukan.');
    } catch (error) {
      if (res.headersSent) return res.end();
      if (!error.status) console.error(error);
      json(res,error.status ?? 500,{error:error.status ? error.message : 'Server gagal memproses permintaan. Coba lagi.'});
    }
  });
  server.once('close',()=>db.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host=process.env.HOST || '127.0.0.1', port=Number(process.env.PORT || 3000);
  const origin=process.env.APP_ORIGIN;
  if (origin && origin !== new URL(origin).origin) throw Error('APP_ORIGIN harus berisi origin tanpa garis miring di akhir.');
  if ((!['127.0.0.1','localhost','::1'].includes(host) || process.env.NODE_ENV === 'production') &&
    !origin?.startsWith('https://')) throw Error('Siapkan APP_ORIGIN HTTPS untuk akses publik.');
  const directory=resolve(process.env.DATA_DIR || join(root,'data'));
  await mkdir(directory,{recursive:true,mode:0o700});
  const server=buildServer({ dbFile:join(directory,'absensi.sqlite'),adminPassword:process.env.ADMIN_PASSWORD,origin });
  server.listen(port,host,()=>console.log(`Absensi TK Harian siap di ${origin ?? `http://${host}:${port}`}`));
}
