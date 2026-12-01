import { attendancePeriod, bankMatchSql, duplicatePeopleSql, duplicatePersonWarning, locationStatus, nameMatchSql, periodFor, THREE_HOURS, validPoint, workDate } from './rules.mjs';

const divisions=['Pisang','Padi','Infra','GIS','Kantor & Gudang','Keamanan','Lainnya'];
const adminUsername='OJORA';
const photoPrefix='data:image/jpeg;base64,';
const cardPattern=/^TKH1:[A-Za-z0-9_-]{32}$/;
const authorizationPattern=/^Bearer ([A-Za-z0-9_-]{32})$/;
const datePattern=/^\d{4}-\d{2}-\d{2}$/;
const encoder=new TextEncoder();
const oneHour=3_600_000;
const hex=buf=>[...new Uint8Array(buf)].map(x=>x.toString(16).padStart(2,'0')).join('');
const digest=async value=>hex(await crypto.subtle.digest('SHA-256',encoder.encode(value)));
const token=()=>btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))
  .replaceAll('+','-').replaceAll('/','_');
const card=()=> 'TKH1:' + token();
const pin=()=>String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6,'0');
const equal=(a,b)=>{
  if (a.length!==b.length) return false;
  let different=0;
  for (let i=0;i<a.length;i++) different|=a.charCodeAt(i)^b.charCodeAt(i);
  return different===0;
};
const publicPerson=p=>({name:p.name,division:p.division,code:`VIG-${String(p.id).padStart(6,'0')}`});
const attendanceView=row=>({day:row.day,inAt:row.in_at,outAt:row.out_at,complete:row.out_at!==null});
const problem=(status,message)=>{throw Object.assign(new Error(message),{status});};

function label(value,max,name) {
  if (typeof value!=='string' || !value.trim() || value.trim().length>max) problem(400,`Isi ${name} dengan benar.`);
  return value.trim();
}
function division(value) {
  if (!divisions.includes(value)) problem(400,'Pilih divisi yang tersedia.');
  return value;
}
function day(value) {
  if (!datePattern.test(value??'') || !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0,10)!==value) problem(400,'Tanggal tidak valid.');
  return value;
}
function jpeg(value) {
  if (typeof value!=='string' || !value.startsWith(photoPrefix)) problem(400,'Ambil foto dari kamera HP.');
  const encoded=value.slice(photoPrefix.length);
  if (encoded.length>540_000 || encoded.length%4!==0 || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(encoded))
    problem(400,'Foto tidak valid atau terlalu besar.');
  // Check the JPEG end marker without decoding the whole image into memory.
  const end=atob(encoded.slice(-8));
  if (end.charCodeAt(end.length-2)!==255 || end.charCodeAt(end.length-1)!==217)
    problem(400,'Foto tidak terbaca. Ambil ulang.');
  return value;
}
async function parseBody(request) {
  if (request.method!=='POST') return {};
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json'))
    problem(415,'Format permintaan tidak didukung.');
  const reader=request.body?.getReader();
  if (!reader) problem(400,'Permintaan tidak terbaca.');
  const decoder=new TextDecoder();
  let total=0, text='';
  while (true) {
    const {done,value}=await reader.read();
    if (done) break;
    total+=value.byteLength;
    if (total>570_000) { await reader.cancel(); problem(413,'Ukuran permintaan terlalu besar.'); }
    text+=decoder.decode(value,{stream:true});
  }
  try {
    const data=JSON.parse(text+decoder.decode());
    if (!data || Array.isArray(data) || typeof data!=='object') throw Error();
    return data;
  } catch { problem(400,'Permintaan tidak terbaca.'); }
}

async function applyRate(db,key,maximum,span,now) {
  const row=await db.prepare(`INSERT INTO limits(key,count,expires) VALUES(?,1,?)
    ON CONFLICT(key) DO UPDATE SET
    count=CASE WHEN expires<=? THEN 1 ELSE min(count+1,?) END,
    expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END
    RETURNING count`).bind(key,now+span,now,maximum+1,now).first();
  if (row.count>maximum) problem(429,'Terlalu banyak percobaan. Coba lagi nanti.');
}
async function signPin(secret,salt,code) {
  const key=await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return hex(await crypto.subtle.sign('HMAC',key,encoder.encode(salt+':'+code)));
}
async function makeCard(secret) {
  const code=pin(), salt=token();
  return {card:card(),code,salt,hash:await signPin(secret,salt,code)};
}

async function scan(db,input,now) {
  if (typeof input.card!=='string' || !cardPattern.test(input.card)) problem(404,'QR tidak dikenali.');
  const zone=await db.prepare('SELECT lat,lng,radius,revision FROM office WHERE slot=1').first();
  const check=locationStatus(zone,input.position,now);
  const errors={unconfigured:'Area absensi belum ditetapkan admin.',
    stale:'Posisi GPS belum siap. Coba cari posisi lagi.',outside:'Anda berada di luar area absensi.',
    uncertain:'GPS belum cukup akurat atau dekat batas. Coba dari area yang lebih terbuka.'};
  if (check!=='inside') problem(422,errors[check]);
  const person=await db.prepare("SELECT id,name,division FROM people WHERE card=? AND status='active'").bind(input.card).first();
  if (!person) problem(404,'QR tidak aktif atau tidak dikenali.');
  const date=workDate(now), change=token();
  // A single statement handles concurrent scans. The zone revision and active card
  // are checked at write time so a changed location or revoked QR cannot slip in.
  const record=await db.prepare(`INSERT INTO attendance(person_id,day,in_at,action_id)
    SELECT id,?,?,? FROM people WHERE id=? AND card=? AND status='active'
      AND EXISTS(SELECT 1 FROM office WHERE slot=1 AND revision=?)
    ON CONFLICT(person_id,day) DO UPDATE SET
      out_at=CASE WHEN out_at IS NULL AND excluded.in_at>=in_at+? THEN excluded.in_at ELSE out_at END,
      action_id=CASE WHEN out_at IS NULL AND excluded.in_at>=in_at+? THEN excluded.action_id ELSE action_id END
    RETURNING day,in_at,out_at,action_id`).bind(date,now,change,person.id,input.card,zone.revision,THREE_HOURS,THREE_HOURS).first();
  if (!record) problem(409,'Area atau name tag baru berubah. Scan ulang.');
  const action=record.action_id===change?(record.out_at===null?'in':'out'):(record.out_at===null?'early':'complete');
  return {...publicPerson(person),...attendanceView(record),action,earliest:record.in_at+THREE_HOURS};
}

export function makeWorker(clock=Date.now) {
  return {
    async fetch(request,env) {
      const origin=request.headers.get('Origin');
      const allowed=env.APP_ORIGIN;
      const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Vary':'Origin',
        'X-Content-Type-Options':'nosniff'};
      if (origin===allowed && allowed) Object.assign(headers,{'Access-Control-Allow-Origin':allowed,
        'Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, Authorization',
        'Access-Control-Max-Age':'300'});
      const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers});
      if (origin && origin!==allowed) return reply({error:'Buka aplikasi dari link resmi.'},403);
      if (request.method==='OPTIONS') return new Response(null,{status:204,headers});
      try {
        const db=env.ABSENSI_DB;
        const url=new URL(request.url), path=url.pathname, method=request.method;
        const now=clock(), today=workDate(now);
        if (!db || !allowed || (env.ADMIN_PASSWORD?.length??0)<12 || (env.PIN_SECRET?.length??0)<32)
          problem(503,'Penyimpanan belum siap. Hubungi admin.');
        if (method==='POST' && origin!==allowed) problem(403,'Buka aplikasi dari link resmi.');
        if (method==='GET' && path==='/api/public') {
          await db.prepare('SELECT slot FROM office LIMIT 1').first();
          return reply({divisions});
        }
        if (method==='POST' && path==='/api/attendance') return reply(await scan(db,await parseBody(request),now));
        if (method==='POST' && path==='/api/check') {
          const input=await parseBody(request);
          if (typeof input.pin!=='string' || !/^\d{6}$/.test(input.pin)) problem(400,'Masukkan PIN Cek Absen enam angka.');
          if (typeof input.card!=='string' || !cardPattern.test(input.card)) problem(404,'QR tidak dikenali.');
          const p=await db.prepare("SELECT id,name,division,pin_salt,pin_hash FROM people WHERE card=? AND status='active'").bind(input.card).first();
          if (!p) problem(404,'QR tidak aktif atau tidak dikenali.');
          await applyRate(db,`pin:${p.id}`,8,300_000,now);
          if (!equal(await signPin(env.PIN_SECRET,p.pin_salt,input.pin),p.pin_hash)) problem(403,'PIN Cek Absen tidak cocok.');
          await db.prepare('DELETE FROM limits WHERE key=?').bind(`pin:${p.id}`).run();
          const dates=attendancePeriod(today,input);
          if (!dates) problem(400,'Pilih bulan, tahun, dan periode yang valid.');
          const {from,to}=dates;
          const r=await db.batch([
            db.prepare("SELECT photo FROM people WHERE id=? AND card=? AND pin_hash=? AND status='active'").bind(p.id,input.card,p.pin_hash),
            db.prepare('SELECT day,in_at,out_at FROM attendance WHERE person_id=? AND day BETWEEN ? AND ? ORDER BY day').bind(p.id,from,to)
          ]);
          if (!r[0].results[0]) problem(409,'Name tag baru berubah. Scan ulang.');
          const rows=r[1].results.map(attendanceView);
          return reply({...publicPerson(p),from,to,rows,days:rows.filter(x=>x.complete).length,
            incomplete:rows.filter(x=>!x.complete).length,photo:r[0].results[0].photo});
        }
        if (method==='POST' && path==='/api/admin/login') {
          const input=await parseBody(request);
          const ip=await digest(env.PIN_SECRET+(request.headers.get('CF-Connecting-IP')??'unknown'));
          await applyRate(db,`login:${ip}`,12,300_000,now);
          const match=typeof input.password==='string' && input.password.length<=1024 &&
            equal(await digest(input.password),await digest(env.ADMIN_PASSWORD));
          if (!match || typeof input.username!=='string' || input.username.trim().toUpperCase()!==adminUsername)
            problem(403,'Username atau kata sandi salah.');
          const session=token();
          await db.batch([
            db.prepare('DELETE FROM sessions WHERE expires<=?').bind(now),
            db.prepare('DELETE FROM limits WHERE expires<=? OR key=?').bind(now,`login:${ip}`),
            db.prepare('INSERT INTO sessions(token,expires) VALUES(?,?)').bind(await digest(session),now+8*oneHour)
          ]);
          return reply({token:session});
        }
        if (!path.startsWith('/api/admin/')) problem(404,'Halaman tidak ditemukan.');
        const supplied=request.headers.get('Authorization')?.match(authorizationPattern)?.[1];
        const hash=supplied&&await digest(supplied);
        if (!hash||!await db.prepare('SELECT token FROM sessions WHERE token=? AND expires>?').bind(hash,now).first())
          problem(401,'Masuk sebagai admin.');
        if (method==='POST' && path==='/api/admin/register') {
          const input=await parseBody(request), name=label(input.name,100,'nama'), div=division(input.division), photo=jpeg(input.photo);
          const key=await digest(JSON.stringify([name.toLowerCase(),div,photo]));
          const existing=await db.prepare("SELECT id FROM people WHERE pending_key=?").bind(key).first();
          if (existing) return reply({id:existing.id,registration:`DFT-${String(existing.id).padStart(6,'0')}`,status:'pending'},201);
          const ip=await digest(env.PIN_SECRET+(request.headers.get('CF-Connecting-IP')??'unknown'));
          await applyRate(db,`reg:${ip}`,40,oneHour,now);
          await applyRate(db,'registration',120,24*oneHour,now);
          const person=await db.prepare(`INSERT INTO people(name,division,photo,registered_at,pending_key)
            VALUES(?,?,?,?,?) ON CONFLICT(pending_key) DO UPDATE SET pending_key=excluded.pending_key RETURNING id`)
            .bind(name,div,photo,now,key).first();
          return reply({id:person.id,registration:`DFT-${String(person.id).padStart(6,'0')}`,status:'pending'},201);
        }
        if (method==='POST' && path==='/api/admin/logout') {
          await db.prepare('DELETE FROM sessions WHERE token=?').bind(hash).run();
          return reply({ok:true});
        }
        if (method==='GET' && path==='/api/admin/state') {
          const state=await db.batch([
            db.prepare('SELECT id,name,division,bank,status,note FROM people ORDER BY id DESC'),
            db.prepare('SELECT lat,lng,radius FROM office WHERE slot=1')
          ]);
          return reply({people:state[0].results.map(p=>({...p,...publicPerson(p)})),office:state[1].results[0]??null,
            today,period:periodFor(today),divisions});
        }
        if (method==='POST' && path==='/api/admin/office') {
          const {lat,lng,radius}=await parseBody(request);
          if (!validPoint(lat,lng)||!Number.isFinite(radius)||radius<10||radius>2000)
            problem(400,'Pilih titik peta dan radius 10–2.000 meter.');
          await db.prepare(`INSERT INTO office VALUES(1,?,?,?,?) ON CONFLICT(slot) DO UPDATE SET
            lat=excluded.lat,lng=excluded.lng,radius=excluded.radius,revision=excluded.revision`)
            .bind(lat,lng,radius,token()).run();
          return reply({ok:true,office:{lat,lng,radius}});
        }
        if (method==='GET' && path==='/api/admin/report') {
          const from=day(url.searchParams.get('from')), to=day(url.searchParams.get('to'));
          if (from>to||Date.parse(to)-Date.parse(from)>92*24*oneHour) problem(400,'Gunakan rentang maksimal 93 hari.');
          const result=await db.prepare(`SELECT a.day,a.in_at,a.out_at,p.id,p.name,p.division,
             EXISTS(SELECT 1 FROM corrections c WHERE c.person_id=a.person_id AND c.day=a.day) AS corrected
             FROM attendance a JOIN people p ON p.id=a.person_id
             WHERE a.day BETWEEN ? AND ? ORDER BY a.day DESC,p.name LIMIT 10001`).bind(from,to).all();
          if (result.results.length>10000) problem(422,'Pilih rentang yang lebih pendek.');
          return reply({rows:result.results.map(r=>({...publicPerson(r),...attendanceView(r),id:r.id,corrected:!!r.corrected}))});
        }
        if (method==='POST' && path==='/api/admin/correction') {
          const input=await parseBody(request), date=day(input.day), reason=label(input.reason,300,'alasan koreksi');
          if (!Number.isSafeInteger(input.id)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time??''))
            problem(400,'Isi jam keluar dengan benar.');
          const out=Date.parse(`${date}T${input.time}:00+07:00`), change=token();
          if (out>now) problem(400,'Jam keluar tidak boleh di masa depan.');
          const result=await db.batch([
            db.prepare(`UPDATE attendance SET out_at=?,action_id=? WHERE person_id=? AND day=?
              AND out_at IS NULL AND in_at+?<=?`).bind(out,change,input.id,date,THREE_HOURS,out),
            db.prepare(`INSERT INTO corrections(person_id,day,previous_out,new_out,reason,actor,time,change_id)
              SELECT person_id,day,NULL,out_at,?,'Admin',?,? FROM attendance
              WHERE person_id=? AND day=? AND action_id=?`).bind(reason,now,change,input.id,date,change)
          ]);
          if (!result[0].meta.changes) problem(409,'Absensi sudah lengkap atau jam keluar belum tiga jam setelah masuk.');
          return reply({ok:true});
        }
        const match=path.match(/^\/api\/admin\/person\/(\d+)\/(photo|nametag|edit|rotate|deactivate)$/);
        if (!match) problem(404,'Halaman tidak ditemukan.');
        const id=Number(match[1]), action=match[2];
        const person=await db.prepare('SELECT id,name,division,status,card FROM people WHERE id=?').bind(id).first();
        if (!person) problem(404,'Karyawan tidak ditemukan.');
        if (method==='GET' && action==='photo') {
          const {photo}=await db.prepare('SELECT photo FROM people WHERE id=?').bind(id).first();
          return reply({photo});
        }
        if (method==='GET' && action==='nametag') {
          if (person.status!=='active') problem(409,'Name tag hanya tersedia untuk karyawan aktif.');
          return reply({...publicPerson(person),card:person.card});
        }
        if (method==='POST' && action==='rotate') {
          const next=await makeCard(env.PIN_SECRET);
          const r=await db.batch([
            db.prepare("UPDATE people SET card=?,pin_salt=?,pin_hash=? WHERE id=? AND status='active'")
              .bind(next.card,next.salt,next.hash,id),
            db.prepare('DELETE FROM limits WHERE key=?').bind(`pin:${id}`)
          ]);
          if (!r[0].meta.changes) problem(409,'Aktifkan karyawan dahulu.');
          return reply({pin:next.code});
        }
        if (method==='POST' && action==='deactivate') {
          const r=await db.prepare("UPDATE people SET status='inactive',card=NULL,pin_hash=NULL,pin_salt=NULL,pending_key=NULL WHERE id=? AND status<>'inactive'").bind(id).run();
          if (!r.meta.changes) problem(409,'Karyawan sudah diarsipkan.');
          return reply({ok:true});
        }
        if (method==='POST' && action==='edit') {
          const input=await parseBody(request), mode=input.mode, name=label(input.name,100,'nama'), div=division(input.division);
          if (!['approve','save','return'].includes(mode)) problem(400,'Tindakan tidak valid.');
          const bank=typeof input.bank==='string'?input.bank.trim().replace(/[ -]/g,''):'';
          const note=String(input.note??'').trim().slice(0,300);
          if ((mode==='approve'||person.status==='active'||bank)&&!/^\d{5,30}$/.test(bank)) problem(400,'Isi rekening dengan 5–30 angka.');
          if (mode==='approve'&&person.status==='active') problem(409,'Pendaftaran sudah disetujui.');
          if (mode==='return'&&(!note||!['pending','returned'].includes(person.status))) problem(409,'Pendaftaran yang dikembalikan harus disertai catatan.');
          const checkDuplicates=mode!=='return'&&input.reviewed!==true;
          const guard=`AND (?=0 OR NOT EXISTS(SELECT 1 FROM people WHERE id<>? AND (${nameMatchSql} OR ${bankMatchSql})))`;
          const guardArgs=[Number(checkDuplicates),id,name,bank];
          const next=mode==='approve'?await makeCard(env.PIN_SECRET):null;
          const r=await (next
            ? db.prepare(`UPDATE people SET name=?,division=?,bank=?,note=?,status='active',card=?,pin_salt=?,pin_hash=?,pending_key=NULL WHERE id=? AND status=? ${guard}`)
              .bind(name,div,bank,note,next.card,next.salt,next.hash,id,person.status,...guardArgs)
            : db.prepare(`UPDATE people SET name=?,division=?,bank=?,note=?,status=? WHERE id=? AND status=? AND card IS ? ${guard}`)
              .bind(name,div,bank,note,mode==='return'?'returned':person.status,id,person.status,person.card,...guardArgs)
          ).run();
          if (!r.meta.changes) {
            const warning=checkDuplicates && duplicatePersonWarning(await db.prepare(duplicatePeopleSql).bind(name,bank,id).first());
            problem(409,warning||'Data baru berubah. Muat ulang daftar.');
          }
          return reply({ok:true,pin:next?.code??null});
        }
        problem(404,'Halaman tidak ditemukan.');
      } catch (error) {
        return reply({error:error.status?error.message:'Server belum dapat memproses permintaan. Coba lagi.'},error.status??500);
      }
    }
  };
}

export default makeWorker();
