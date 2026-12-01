import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { makeWorker } from '../cloudflare/worker.mjs';
import { THREE_HOURS } from '../cloudflare/rules.mjs';

function makeD1(sqlite) {
  return {
    prepare(sql) {
      const statement=sqlite.prepare(sql);
      const prepared=(args=[])=>({
        bind: (...params)=>prepared(params),
        first:async()=>statement.get(...args)??null,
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
          ...await statement.all(),meta:{changes:sqlite.prepare('SELECT changes() AS n').get().n}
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
  const {pin}=await call(home+'/edit',{...input,mode:'approve',bank:'0012345'},true);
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
  const zone={lat:-7.12,lng:109.05,radius:65};
  const scan=async(status=200,latitude=zone.lat)=>call('/api/attendance',{card,position:{lat:latitude,lng:zone.lng,accuracy:4,timestamp:now}},false,status);
  await scan(422);
  await call('/api/admin/office',zone,true);
  await scan(422,zone.lat+0.01);
  const entries=await Promise.all([scan(),scan()]);
  assert.deepEqual(entries.map(a=>a.action).sort(),['early','in']);
  const wrong=pin==='000000'?'000001':'000000';
  await call('/api/check',{card,pin:wrong},false,403);
  const draft=await call('/api/check',{card,pin});
  assert.equal(draft.incomplete,1);
  assert.equal(draft.days,0);
  assert.equal(draft.photo,photo);
  assert.equal(draft.from,'2026-12-16');
  assert.equal(draft.to,'2026-12-31');
  const month=await call('/api/check',{card,pin,monthly:true});
  assert.deepEqual([month.from,month.to,month.incomplete],['2026-12-01','2026-12-31',1]);
  const firstHalf=await call('/api/check',{card,pin,month:'2026-12',part:'first'});
  assert.deepEqual([firstHalf.from,firstHalf.to,firstHalf.rows.length],['2026-12-01','2026-12-15',0]);
  const secondHalf=await call('/api/check',{card,pin,month:'2026-12',part:'second'});
  assert.deepEqual([secondHalf.from,secondHalf.to,secondHalf.rows.length],['2026-12-16','2026-12-31',1]);
  const earlier=await call('/api/check',{card,pin,monthly:true,previous:true});
  assert.deepEqual([earlier.from,earlier.to,earlier.rows.length],['2026-11-01','2026-11-30',0]);
  now=base+THREE_HOURS-1;
  assert.equal((await scan()).action,'early');
  now=base+THREE_HOURS;
  const leaving=await Promise.all([scan(),scan()]);
  assert.deepEqual(leaving.map(x=>x.action).sort(),['complete','out']);
  assert.equal((await call('/api/check',{card,pin})).days,1);
  const r=await call('/api/admin/report?from=2026-12-16&to=2026-12-16',undefined,true);
  assert.equal(r.rows.length,1);
  assert.equal(r.rows[0].outAt,now);
  now=Date.parse('2026-12-17T07:00:00+07:00');
  await call('/api/admin/state',undefined,true,401);
  session=(await call('/api/admin/login',{username:'ojora',password})).token;
  assert.equal((await scan()).action,'in');
  now+=THREE_HOURS;
  await call('/api/admin/correction',{id,day:'2026-12-17',time:'10:00',reason:'Jam keluar dibuktikan'},true);
  assert.equal((await call('/api/admin/report?from=2026-12-17&to=2026-12-17',undefined,true)).rows[0].corrected,true);
  const replacement=await call(home+'/rotate',{},true);
  const newTag=await call(home+'/nametag',undefined,true);
  assert.equal(newTag.code,code);
  assert.notEqual(newTag.card,card);
  assert.equal((await call('/api/check',{card:newTag.card,pin:replacement.pin,monthly:true})).days,2);
  await scan(404);
  await call(home+'/deactivate',{},false,401);
  await call(home+'/deactivate',{},true);
  await call('/api/check',{card:newTag.card,pin:replacement.pin,monthly:true},false,404);
  assert.equal((await call('/api/admin/report?from=2026-12-01&to=2026-12-31',undefined,true)).rows.length,2);
  const pendingArchive=await call('/api/admin/register',{name:'Arsip Uji',division:'Padi',photo},true,201);
  await call('/api/admin/person/'+pendingArchive.id+'/deactivate',{},true);
  const reregistered=await call('/api/admin/register',{name:'Arsip Uji',division:'Padi',photo},true,201);
  assert.notEqual(reregistered.id,pendingArchive.id);
  await call('/api/admin/logout',{},true);
  await call('/api/admin/state',undefined,true,401);
});
