import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { makeWorker } from '../cloudflare/worker.mjs';
import { THREE_HOURS } from '../cloudflare/rules.mjs';
import { totalWorkdays, workMinutes } from '../public/report-export.js';

function makeD1(sqlite) {
  return {
    prepare(sql) {
      const statement=sqlite.prepare(sql);
      const prepared=(args=[])=>({
        bind: (...params)=>prepared(params),
        first:async()=>statement.get(...args)??null,
        allSync:()=>({results:statement.all(...args)}),
        all:async()=>({results:statement.all(...args)}),
        run:async()=>({meta:{changes:statement.run(...args).changes}})
      });
      return prepared();
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const output=[];
        for(const statement of statements) output.push({
          ...statement.allSync(),meta:{changes:sqlite.prepare('SELECT changes() AS n').get().n}
        });
        sqlite.exec('COMMIT');
        return output;
      } catch(error) { sqlite.exec('ROLLBACK'); throw error; }
    }
  };
}

test('Worker D1 melindungi foto, mengatur geofence, dan mencatat scan yang bertabrakan',async t=>{
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  sqlite.exec(await readFile(new URL('../cloudflare/migrations/0001_attendance.sql',import.meta.url),'utf8'));
  sqlite.exec(await readFile(new URL('../cloudflare/migrations/0002_scan_activity.sql',import.meta.url),'utf8'));
  sqlite.exec(await readFile(new URL('../cloudflare/migrations/0003_night_shift.sql',import.meta.url),'utf8'));
  sqlite.exec(await readFile(new URL('../cloudflare/migrations/0004_face_scan.sql',import.meta.url),'utf8'));
  sqlite.exec(await readFile(new URL('../cloudflare/migrations/0005_face_queue.sql',import.meta.url),'utf8'));
  const origin='https://vigufarm-web.github.io';
  const password='sandi-contoh-test-clf';
  const env={ABSENSI_DB:makeD1(sqlite),APP_ORIGIN:origin,ADMIN_PASSWORD:password,PIN_SECRET:'pepper-fixture-for-tests-1234567890'};
  const base=Date.parse('2026-12-16T07:00:00+07:00');
  let now=base, session;
  let verifiedFaceId=null;
  const worker=makeWorker(()=>now,async (url,init)=>{
    assert.equal(init.headers.Authorization,'Bearer '+env.FACE_ENGINE_TOKEN);
    const input=JSON.parse(init.body);
    if (url.endsWith('/ready')) return Response.json({ready:true});
    if (url.endsWith('/enroll')) {
      assert.ok(Number.isSafeInteger(input.personId));
      verifiedFaceId=input.personId;
      return Response.json({ok:true});
    }
    if (url.endsWith('/match')) {
      assert.equal(input.personId,null);
      assert.deepEqual([...input.turns].sort(),['left','right']);
      if (input.frames[0]==='/9j/4A==') return Response.json({error:'Wajah hidup belum terverifikasi.'},{status:422});
      return Response.json({personId:verifiedFaceId});
    }
    assert.ok(url.endsWith('/remove'));
    assert.equal(input.personId,verifiedFaceId);
    verifiedFaceId=null;
    return Response.json({ok:true});
  });
  async function call(path,payload,admin=false,status=200,overrideOrigin=origin) {
    const headers={Origin:overrideOrigin};
    if (admin) headers.Authorization='Bearer '+session;
    if (payload!==undefined) headers['Content-Type']='application/json';
    const res=await worker.fetch(new Request('https://absensi.example.test'+path,{
      headers,method:payload===undefined?'GET':'POST',body:payload===undefined?undefined:JSON.stringify(payload)
    }),env);
    const json=await res.json();
    assert.equal(res.status,status,JSON.stringify(json));
    return json;
  }
  const health=await worker.fetch(new Request('https://absensi.example.test/api/public',{headers:{Origin:origin}}),env);
  assert.equal(health.headers.get('Access-Control-Allow-Origin'),origin);
  assert.equal(health.status,200);
  assert.equal((await health.json()).serverTime,base);
  await call('/api/public',undefined,false,403,'https://asing.example.test');
  await call('/api/admin/state',undefined,false,401);
  const photo='data:image/jpeg;base64,/9j/4P/Z';
  const input={name:'Pekerja Uji Cloudflare',division:'Pisang',photo};
  await call('/api/register',input,false,404);
  await call('/api/admin/register',input,false,401);
  await call('/api/admin/login',{username:'OJORA',password:'salah'},false,403);
  await call('/api/admin/login',{username:'bukan-admin',password},false,403);
  await call('/api/admin/login',{password},false,403);
  session=(await call('/api/admin/login',{username:'OJORA',password})).token;
  const pending=await call('/api/admin/register',input,true,201);
  assert.equal((await call('/api/admin/register',input,true,201)).registration,pending.registration);
  const state=await call('/api/admin/state',undefined,true);
  const id=state.people[0].id, home='/api/admin/person/'+id;
  assert.equal(pending.id,id);
  await call(home+'/photo',undefined,false,401);
  await call(home+'/nametag',undefined,true,409);
  await call(home+'/edit',{...input,mode:'approve',bank:''},true,400);
  await call(home+'/edit',{...input,mode:'approve',bank:'0012345'},true);
  const {card,code}=await call(home+'/nametag',undefined,true);
  assert.equal((await call(home+'/nametag',undefined,true)).card,card);
  assert.match(card,/^TKH1:[A-Za-z0-9_-]{32}$/);
  const sameName=await call('/api/admin/register',{...input,division:'Padi'},true,201);
  const duplicateRoute='/api/admin/person/'+sameName.id;
  const duplicate={name:input.name,division:'Padi',mode:'approve',bank:'00 123-45'};
  const nameOnly=await call(duplicateRoute+'/edit',{...duplicate,bank:'0012346'},true,409);
  assert.match(nameOnly.error,/Nama lengkap sama/);
  assert.doesNotMatch(nameOnly.error,/Nomor rekening sama/);
  const bankOnly=await call(duplicateRoute+'/edit',{...duplicate,name:'Nama Berbeda'},true,409);
  assert.match(bankOnly.error,/Nomor rekening sama/);
  assert.doesNotMatch(bankOnly.error,/Nama lengkap sama/);
  await call(duplicateRoute+'/edit',{...duplicate,reviewed:true},true);
  const duplicateTag=await call(duplicateRoute+'/nametag',undefined,true);
  assert.notEqual(duplicateTag.card,card);
  assert.notEqual(duplicateTag.code,code);
  await call(duplicateRoute+'/edit',{...duplicate,name:'Tari Uji Cloudflare',bank:'0012346',mode:'save'},true);
  const zone={lat:-7.12,lng:109.05,radius:65};
  const device1='1'.repeat(32), device2='2'.repeat(32);
  const scan=async(status=200,latitude=zone.lat,deviceId=device1)=>call('/api/attendance',
    {card,deviceId,position:{lat:latitude,lng:zone.lng,accuracy:4,timestamp:now}},false,status);
  await scan(422);
  await call('/api/admin/office',zone,true);
  await scan(422,zone.lat+0.01);
  const entries=await Promise.all([scan(),scan()]);
  assert.deepEqual(entries.map(a=>a.action).sort(),['early','in']);
  assert.equal(entries.find(r=>r.action==='in').photo,photo);
  assert.equal((await call('/api/attendance',{card:duplicateTag.card,deviceId:device1,
    position:{lat:zone.lat,lng:zone.lng,accuracy:4,timestamp:now}})).action,'in');
  const draft=await call('/api/check',{card,month:'2026-11',part:'full',previous:true});
  assert.deepEqual(draft,{name:input.name,day:'2026-12-16',inAt:base,outAt:null});
  now=base+THREE_HOURS-1;
  assert.equal((await scan()).action,'early');
  now=base+THREE_HOURS;
  const leaving=await Promise.all([scan(200,zone.lat,device2),scan(200,zone.lat,device2)]);
  assert.deepEqual(leaving.map(x=>x.action).sort(),['complete','out']);
  assert.equal(leaving.find(r=>r.action==='out').photo,photo);
  assert.equal((await call('/api/check',{card})).outAt,now);
  const r=await call('/api/admin/report?from=2026-12-16&to=2026-12-16',undefined,true);
  assert.equal(r.rows.length,2);
  const owner=r.rows.find(row=>row.id===id);
  const shared=r.rows.find(row=>row.id===sameName.id);
  assert.equal(owner.outAt,now);
  assert.deepEqual(owner.activity,{in:{owner:input.name,number:1,sameGps:true},out:{owner:input.name,number:2,sameGps:true}});
  assert.deepEqual(shared.activity.in,{owner:input.name,number:1,sameGps:true});
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM attendance_scans').get().n,3);
  now=Date.parse('2026-12-17T07:00:00+07:00');
  assert.deepEqual(await call('/api/check',{card}),{name:input.name,day:'2026-12-17',inAt:null,outAt:null});
  await call('/api/admin/state',undefined,true,401);
  session=(await call('/api/admin/login',{username:'ojora',password})).token;
  assert.equal((await scan()).action,'in');
  now+=THREE_HOURS;
  await call('/api/admin/correction',{id,day:'2026-12-17',time:'10:00',reason:'Jam keluar dibuktikan'},true);
  assert.equal((await call('/api/admin/report?from=2026-12-17&to=2026-12-17',undefined,true)).rows[0].corrected,true);
  await call(home+'/rotate',{},true);
  const newTag=await call(home+'/nametag',undefined,true);
  assert.equal(newTag.code,code);
  assert.notEqual(newTag.card,card);
  assert.equal((await call('/api/check',{card:newTag.card})).outAt,now);
  await scan(404);
  await call(home+'/deactivate',{},false,401);
  await call(home+'/deactivate',{},true);
  await call('/api/check',{card:newTag.card},false,404);
  assert.equal((await call('/api/admin/report?from=2026-12-01&to=2026-12-31',undefined,true)).rows.length,3);
  await call(duplicateRoute+'/edit',{...duplicate,name:'Tari Uji Cloudflare',division:'Keamanan',bank:'0012346',mode:'save'},true);
  now=Date.parse('2027-01-12T23:00:00+07:00');
  const shiftScan=(selection={},status=200)=>call('/api/attendance',{card:duplicateTag.card,deviceId:device2,
    position:{...zone,accuracy:4,timestamp:now},...selection},false,status);
  const question=await shiftScan();
  assert.deepEqual([question.action,question.shiftDay],['ask-night','2027-01-12']);
  assert.equal((await call('/api/check',{card:duplicateTag.card})).inAt,null);
  const night={shiftChoice:'night',shiftDay:question.shiftDay};
  assert.equal((await shiftScan(night)).action,'in');
  assert.equal((await shiftScan(night)).action,'started');
  now=Date.parse('2027-01-13T01:00:00+07:00');
  assert.equal((await shiftScan(night,409)).error,'Pilihan shift kedaluwarsa. Scan ulang.');
  assert.equal((await shiftScan()).action,'early');
  now=Date.parse('2027-01-13T08:00:00+07:00');
  const endTime=now;
  const exits=await Promise.all([shiftScan(),shiftScan()]);
  assert.deepEqual(exits.map(row=>row.action).sort(),['night-complete','out']);
  assert.equal(exits[0].day,'2027-01-12');
  assert.equal(exits[0].outAt,endTime);
  const today=await call('/api/check',{card:duplicateTag.card});
  assert.deepEqual([today.day,today.inAt,today.outAt,today.outPreviousShift],['2027-01-13',null,endTime,true]);
  session=(await call('/api/admin/login',{username:'OJORA',password})).token;
  const overnight=await call('/api/admin/report?from=2027-01-12&to=2027-01-13',undefined,true);
  assert.equal(overnight.rows.length,1);
  assert.equal(workMinutes(overnight.rows[0]),540);
  assert.equal(totalWorkdays(overnight.rows),1);
  assert.equal(overnight.rows[0].activity.out.number,2);
  assert.equal((await shiftScan()).action,'night-complete');
  assert.equal((await shiftScan({shiftChoice:'regular',shiftDay:'2027-01-13'})).action,'in');
  now+=THREE_HOURS;
  assert.equal((await shiftScan()).action,'out');
  now=Date.parse('2027-01-14T21:00:00+07:00');
  const regular=await shiftScan();
  assert.equal(regular.action,'ask-night');
  const regIn=await shiftScan({shiftChoice:'regular',shiftDay:regular.shiftDay});
  assert.equal(regIn.action,'in');
  assert.equal(regIn.nightShift,false);
  now=Date.parse('2027-01-15T06:00:00+07:00');
  assert.equal((await shiftScan()).action,'in');
  now=Date.parse('2027-01-15T08:00:00+07:00');
  session=(await call('/api/admin/login',{username:'OJORA',password})).token;
  await call('/api/admin/correction',{id:sameName.id,day:'2027-01-14',outDay:'2027-01-15',time:'06:00',reason:'Verifikasi shift malam'},true);
  const corrected=await call('/api/admin/report?from=2027-01-14&to=2027-01-14',undefined,true);
  assert.equal(workMinutes(corrected.rows[0]),540);
  assert.equal(corrected.rows[0].corrected,true);
  now=Date.parse('2027-01-18T15:23:00+07:00');
  assert.equal((await shiftScan()).action,'in');
  now=Date.parse('2027-01-19T08:23:00+07:00');
  const nextMorning=await Promise.all([shiftScan(),shiftScan()]);
  assert.deepEqual(nextMorning.map(row=>row.action).sort(),['early','in']);
  assert.ok(nextMorning.every(row=>row.day==='2027-01-19' && row.inAt===now));
  session=(await call('/api/admin/login',{username:'OJORA',password})).token;
  const days=await call('/api/admin/report?from=2027-01-18&to=2027-01-19',undefined,true);
  assert.deepEqual(days.rows.map(row=>[row.day,row.outAt]),[['2027-01-19',null],['2027-01-18',null]]);
  now=Date.parse('2027-01-19T21:00:00+07:00');
  assert.equal((await shiftScan()).action,'out');
  session=(await call('/api/admin/login',{username:'OJORA',password})).token;
  await call(duplicateRoute+'/edit',{...duplicate,name:'Tari Uji Cloudflare',bank:'0012346',mode:'save'},true);
  now=Date.parse('2027-01-20T22:00:00+07:00');
  assert.match((await shiftScan({shiftChoice:'night',shiftDay:'2027-01-20'},409)).error,/hanya untuk divisi Keamanan/);
  assert.equal((await shiftScan()).action,'in');
  session=(await call('/api/admin/login',{username:'OJORA',password})).token;
  const pendingArchive=await call('/api/admin/register',{name:'Arsip Uji',division:'Padi',photo},true,201);
  await call('/api/admin/person/'+pendingArchive.id+'/deactivate',{},true);
  const reregistered=await call('/api/admin/register',{name:'Arsip Uji',division:'Padi',photo},true,201);
  assert.notEqual(reregistered.id,pendingArchive.id);
  Object.assign(env,{FACE_MODE:'required',FACE_ENGINE_URL:'https://face.example.test',FACE_ENGINE_TOKEN:'server-fixture-token-only-zx1234567'});
  now=Date.parse('2027-01-21T23:00:00+07:00');
  session=(await call('/api/admin/login',{username:'OJORA',password})).token;
  await call(duplicateRoute+'/edit',{...duplicate,name:'Tari Uji Cloudflare',division:'Keamanan',bank:'0012346',mode:'save'},true);
  assert.deepEqual((await call('/api/public')).face,{required:true,preferred:false,ready:true});
  await call('/api/attendance',{card:duplicateTag.card},false,403);
  await call('/api/check',{card:duplicateTag.card},false,403);
  await call(duplicateRoute+'/face-start',{},false,401);
  const frames=Array(5).fill('/9j/4P/Z');
  const enrollment=await call(duplicateRoute+'/face-start',{},true);
  await call(duplicateRoute+'/face-enroll',{proof:enrollment.proof,frames},true);
  assert.equal((await call('/api/admin/state',undefined,true)).people.find(p=>p.id===sameName.id).face_registered,1);
  const faceInput=()=>({purpose:'attendance',position:{...zone,accuracy:4,timestamp:now},deviceId:device1});
  const fake=await call('/api/face/start',faceInput());
  await call('/api/face/finish',{...faceInput(),proof:fake.proof,frames:Array(5).fill('/9j/4A==')},false,422);
  await call('/api/face/finish',{...faceInput(),proof:fake.proof,frames},false,409);
  const faceIn=await call('/api/face/start',faceInput());
  const faceQuestion=await call('/api/face/finish',{...faceInput(),proof:faceIn.proof,frames,personId:id});
  assert.equal(faceQuestion.action,'ask-night');
  assert.equal(faceQuestion.code,duplicateTag.code);
  const shift={...faceInput(),proof:faceQuestion.shiftProof,shiftChoice:'night',shiftDay:faceQuestion.shiftDay};
  assert.equal((await call('/api/face/shift',shift)).action,'in');
  await call('/api/face/shift',shift,false,409);
  now=Date.parse('2027-01-22T08:00:00+07:00');
  const faceOut=await call('/api/face/start',faceInput());
  assert.equal(workMinutes(await call('/api/face/finish',{...faceInput(),proof:faceOut.proof,frames})),540);
  const faceCheck=await call('/api/face/start',{purpose:'check'});
  const check=await call('/api/face/finish',{purpose:'check',proof:faceCheck.proof,frames});
  assert.equal(check.outAt,now);
  assert.equal(Object.hasOwn(check,'photo'),false);
  env.FACE_MODE='preferred';
  assert.deepEqual((await call('/api/public')).face,{required:false,preferred:true,ready:true});
  assert.deepEqual(await call('/api/check',{card:duplicateTag.card}),check);
  now=Date.parse('2027-01-23T08:00:00+07:00');
  const morning=await call('/api/face/start',faceInput());
  assert.equal((await call('/api/face/finish',{...faceInput(),proof:morning.proof,frames})).action,'in');
  const qrBackup=()=>call('/api/attendance',{card:duplicateTag.card,...faceInput()});
  assert.equal((await qrBackup()).action,'early');
  now+=3*60*60*1000;
  const qrOut=await qrBackup();
  assert.equal(qrOut.action,'out');
  assert.equal(workMinutes(qrOut),180);
  const completed=await call('/api/face/start',faceInput());
  assert.equal((await call('/api/face/finish',{...faceInput(),proof:completed.proof,frames})).action,'complete');
  session=(await call('/api/admin/login',{username:'OJORA',password})).token;
  await call(duplicateRoute+'/face-remove',{},true);
  assert.equal((await call('/api/admin/state',undefined,true)).people.find(p=>p.id===sameName.id).face_registered,0);
  const daily={name:'Harian Uji Tanpa Foto',division:'Alat Berat & Kendaraan',type:'daily'};
  await call('/api/admin/register',{...daily,type:'monthly'},true,400);
  const {id:dailyId}=await call('/api/admin/register',daily,true,201);
  const dailyRoute='/api/admin/person/'+dailyId;
  await call(dailyRoute+'/edit',{name:daily.name,division:daily.division,mode:'approve'},true);
  const dailyCard=await call(dailyRoute+'/nametag',undefined,true);
  assert.equal(dailyCard.has_photo,0);
  assert.match(dailyCard.code,/^VIG-\d{6}$/);
  assert.deepEqual(await call(dailyRoute+'/photo',undefined,true),{photo:''});
  assert.equal((await call('/api/check',{card:dailyCard.card})).name,daily.name);
  const dailyScan=await call('/api/attendance',{...faceInput(),card:dailyCard.card});
  assert.equal(dailyScan.action,'in');
  assert.equal(dailyScan.photo,'');
  await call('/api/admin/logout',{},true);
  await call('/api/admin/state',undefined,true,401);
});

test('rekap utama dan empat arsip digabung tanpa duplikasi dan hanya untuk admin',async t=>{
  const migrations=await Promise.all(['0001_attendance','0002_scan_activity','0003_night_shift'].map(name=>
    readFile(new URL(`../cloudflare/migrations/${name}.sql`,import.meta.url),'utf8')));
  const origin='https://vigufarm-web.github.io', password='sandi-admin-arsip-uji';
  const env={APP_ORIGIN:origin,ADMIN_PASSWORD:password,PIN_SECRET:'fixture-signing-secret-1234567890'};
  function database(binding) {
    const sqlite=new DatabaseSync(':memory:');
    t.after(()=>sqlite.close());
    sqlite.exec(migrations.join('\n'));
    env[binding]=makeD1(sqlite);
    return sqlite;
  }
  const main=database('ABSENSI_DB');
  const days=['2026-09-28','2026-10-15','2026-11-09','2026-11-15'];
  const archives=days.map((day,i)=>({slot:i+1,from:day,to:day}));
  const archiveDbs=archives.map(({slot})=>database('ABSENSI_ARCHIVE_'+slot));
  env.ABSENSI_ARCHIVES=JSON.stringify(archives);
  function save(sqlite,id,day,hour) {
    const time=Date.parse(day+'T07:00:00+07:00'), device='device-'+id;
    sqlite.prepare("INSERT OR IGNORE INTO people(id,name,division,photo,registered_at,status) VALUES (?,?,'Pisang','',?,'active')")
      .run(id,'Karyawan Uji '+id,time);
    sqlite.prepare('INSERT OR IGNORE INTO scan_devices VALUES (?,?,1)').run(device,id);
    sqlite.prepare('INSERT INTO attendance(person_id,day,in_at,out_at,action_id) VALUES(?,?,?,?,?)')
      .run(id,day,time,time+hour*3_600_000,'change-'+id);
    sqlite.prepare("INSERT INTO attendance_scans VALUES (?,?,'in',?,'lokasi-uji')").run(id,day,device);
  }
  archiveDbs.forEach((db,i)=>save(db,1,days[i],7));
  save(main,1,days[2],8);
  save(main,2,days[2],6);
  save(main,1,'2026-12-02',8);
  save(archiveDbs[2],3,days[2],7);
  const worker=makeWorker(()=>Date.parse('2026-12-02T18:00:00+07:00'));
  async function call(path,body,session) {
    const headers={Origin:origin};
    if (session) headers.Authorization='Bearer '+session;
    if (body) headers['Content-Type']='application/json';
    return worker.fetch(new Request('https://absensi.example.test'+path,
      {method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined}),env);
  }
  const report='/api/admin/report?from=2026-09-28&to=2026-12-02';
  assert.equal((await call(report)).status,401);
  const {token}=await (await call('/api/admin/login',{username:'OJORA',password})).json();
  const {rows}=await (await call(report,undefined,token)).json();
  assert.equal(rows.length,7);
  assert.deepEqual(rows.map(row=>row.day),['2026-12-02',days[3],days[2],days[2],days[2],days[1],days[0]]);
  assert.equal(workMinutes(rows[2]),480);
  assert.equal(workMinutes(rows[3]),360);
  assert.equal(workMinutes(rows[4]),420);
  assert.ok(rows.slice(2,5).every(row=>row.activity.in.sameGps===true));
  assert.equal(rows[5].activity.in.sameGps,false);
  assert.ok(rows.every(row=>!('photo' in row) && !('device_key' in row.activity.in)));
  const current=await (await call('/api/admin/report?from=2026-12-02&to=2026-12-02',undefined,token)).json();
  assert.equal(current.rows.length,1);
  env.ABSENSI_ARCHIVES=JSON.stringify([...archives,{slot:5,from:'2026-11-22',to:'2026-11-22'}]);
  assert.equal((await call(report,undefined,token)).status,503);
  assert.equal((await call('/api/public')).status,200);
});

test('100 scan wajah menunggu giliran dan hanya dua sesi membuka kamera',async t=>{
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  for (const file of ['0001_attendance','0002_scan_activity','0003_night_shift','0004_face_scan','0005_face_queue'])
    sqlite.exec(await readFile(new URL(`../cloudflare/migrations/${file}.sql`,import.meta.url),'utf8'));
  const origin='https://vigufarm-web.github.io', count=100;
  const env={ABSENSI_DB:makeD1(sqlite),APP_ORIGIN:origin,ADMIN_PASSWORD:'test-password-workers',
    PIN_SECRET:'test-signing-secret-workers-only-1234',FACE_MODE:'required',
    FACE_ENGINE_URL:'https://face.test',FACE_ENGINE_TOKEN:'face-machine-test-token-only-1234'};
  const lat=-7.12,lng=109.05;
  sqlite.prepare('INSERT INTO office VALUES(1,?,?,65,?)').run(lat,lng,'test');
  let now=Date.parse('2027-01-12T07:00:00+07:00');
  let running=0,peak=0,ready=true,busyOnce=true;
  const person=sqlite.prepare("INSERT INTO people(name,division,photo,registered_at,status) VALUES(?,'Pisang','',?,'active')");
  const mark=sqlite.prepare('INSERT INTO face_enrollments VALUES(?)');
  const fixtures=Array.from({length:count},(_,i)=>{
    mark.run(person.run('Uji wajah '+i,now).lastInsertRowid);
    const frame=btoa(String.fromCharCode(255,216,255,224,0,i));
    return {frames:Array(5).fill(frame),deviceId:i.toString(16).padStart(32,'0')};
  });
  const worker=makeWorker(()=>now,async (url,options)=>{
    if (url.endsWith('/ready')) return Response.json({ready});
    assert.ok(url.endsWith('/match'));
    running++;
    peak=Math.max(peak,running);
    await new Promise(resolve=>setImmediate(resolve));
    running--;
    if (busyOnce) {busyOnce=false;return Response.json({error:'sibuk'},{status:503});}
    const personId=atob(JSON.parse(options.body).frames[0]).charCodeAt(5)+1;
    return Response.json({personId});
  });
  async function call(path,payload,status=200) {
    const res=await worker.fetch(new Request('https://absensi.test/api/face/'+path,{
      method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({purpose:'attendance',position:{lat,lng,accuracy:4,timestamp:now},...payload})
    }),env);
    const value=await res.json();
    assert.equal(res.status,status,JSON.stringify(value));
    return value;
  }
  const started=await Promise.all(fixtures.map(()=>call('start',{})));
  assert.equal(started.filter(item=>item.state==='ready').length,2);
  assert.equal(started.filter(item=>item.state==='waiting').length,98);
  assert.ok(started.filter(item=>item.state==='waiting').every(item=>item.turns===undefined));

  const byHash=new Map(started.map((ticket,i)=>[createHash('sha256').update(ticket.proof).digest('hex'),{...ticket,...fixtures[i]}]));
  const ordered=sqlite.prepare('SELECT proof_hash FROM face_queue ORDER BY id').all().map(row=>byHash.get(row.proof_hash));
  const scan=ticket=>({proof:ticket.proof,frames:ticket.frames,deviceId:ticket.deviceId});
  await call('finish',scan(ordered[2]),409);
  const first=await call('finish',scan(ordered[0]),202);
  assert.equal(first.state,'retry');
  assert.equal((await call('queue',{proof:ordered[2].proof})).state,'waiting');
  for (let i=0;i<count;i+=2) {
    const pair=ordered.slice(i,i+2);
    if (i+2<count) assert.equal((await call('queue',{proof:ordered[i+2].proof})).state,'waiting');
    const admitted=await Promise.all(pair.map(ticket=>call('queue',{proof:ticket.proof})));
    assert.ok(admitted.every(item=>item.state==='ready'));
    const checked=await Promise.all(pair.map(ticket=>call('finish',scan(ticket))));
    assert.ok(checked.every(item=>item.action==='in'));
  }
  assert.equal(peak,2);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM attendance').get().n,100);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM face_queue').get().n,0);
  await call('finish',scan(ordered[0]),409);

  ready=false;
  const offline=await call('start',{});
  assert.equal(offline.state,'waiting');
  assert.equal(offline.serverBusy,true);
  ready=true;
  const reserved=await call('queue',{proof:offline.proof});
  assert.equal(reserved.state,'ready');
  const canceled=await call('start',{});
  assert.equal(canceled.state,'ready');
  const next=await call('start',{});
  assert.equal(next.state,'waiting');
  await call('cancel',{proof:canceled.proof});
  assert.equal((await call('queue',{proof:next.proof})).state,'ready');
  const abandoned=await call('start',{});
  now+=36_000;
  await call('queue',{proof:abandoned.proof},409);
});

test('100 karyawan memindai serentak tanpa absen dobel',async t=>{
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  for (const file of ['0001_attendance','0002_scan_activity','0003_night_shift'])
    sqlite.exec(await readFile(new URL(`../cloudflare/migrations/${file}.sql`,import.meta.url),'utf8'));
  const origin='https://vigufarm-web.github.io';
  const env={ABSENSI_DB:makeD1(sqlite),APP_ORIGIN:origin,ADMIN_PASSWORD:'test-password-workers',
    PIN_SECRET:'test-signing-secret-workers-only-1234'};
  const latitude=-7.12,longitude=109.05, count=100;
  sqlite.prepare('INSERT INTO office VALUES(1,?,?,65,?)').run(latitude,longitude,'test');
  let now=Date.parse('2027-01-12T23:00:00+07:00');
  const ins=sqlite.prepare("INSERT INTO people(name,division,photo,registered_at,status,card) VALUES(?, 'Keamanan', '', ?, 'active', ?)");
  const cards=Array.from({length:count},(_,i)=>{
    const card='TKH1:'+String(i).padStart(32,'0');
    ins.run('Nama uji '+i,now,card);
    return card;
  });
  const worker=makeWorker(()=>now);
  async function request(card,i,selection) {
    const response=await worker.fetch(new Request('https://absensi.example.test/api/attendance',{
      method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({card,deviceId:i.toString(16).padStart(32,'0'),...selection,
        position:{lat:latitude,lng:longitude,accuracy:4,timestamp:now}})
    }),env);
    assert.equal(response.status,200);
    return response.json();
  }
  const started=performance.now();
  const prompts=await Promise.all(cards.map((card,i)=>request(card,i)));
  assert.ok(prompts.every(row=>row.action==='ask-night'));
  const insResults=await Promise.all(cards.map((card,i)=>request(card,i,{shiftChoice:'night',shiftDay:'2027-01-12'})));
  const msIn=Math.round(performance.now()-started);
  assert.equal(insResults.filter(row=>row.action==='in').length,count);
  now=Date.parse('2027-01-13T08:00:00+07:00');
  const ending=performance.now();
  const outResults=await Promise.all(cards.map((card,i)=>request(card,i)));
  const msOut=Math.round(performance.now()-ending);
  assert.equal(outResults.filter(row=>row.action==='out' && workMinutes(row)===540).length,count);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM attendance').get().n,count);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM attendance_scans').get().n,count*2);
  t.diagnostic(`Simulasi Worker + SQLite. 100 masuk: ${msIn} ms. 100 keluar: ${msOut} ms.`);
});
