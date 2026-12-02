import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
  const origin='https://vigufarm-web.github.io';
  const password='sandi-contoh-test-clf';
  const env={ABSENSI_DB:makeD1(sqlite),APP_ORIGIN:origin,ADMIN_PASSWORD:password,PIN_SECRET:'pepper-fixture-for-tests-1234567890'};
  const base=Date.parse('2026-12-16T07:00:00+07:00');
  let now=base, session;
  const worker=makeWorker(()=>now);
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
  await call('/api/admin/logout',{},true);
  await call('/api/admin/state',undefined,true,401);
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
