import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { PNG } from 'pngjs';
import { buildServer } from '../server.mjs';
import { locationStatus, monthRange, nextScan, periodFor, THREE_HOURS, workDate } from '../cloudflare/rules.mjs';

const require=createRequire(import.meta.url);
const jsQR=require('jsqr');
const zone={lat:-7.123,lng:109.05,radius:60};
const base=Date.parse('2026-12-15T07:00:00+07:00');
let now=base, url, server, session;
const password='fixture-only-password';
// The API suite uses a tiny test marker. Browser capture encodes the actual JPEG.
const photo='data:image/jpeg;base64,/9j/2Q==';

before(async()=>{
  server=buildServer({dbFile:':memory:',adminPassword:password,now:()=>now});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  url=`http://127.0.0.1:${server.address().port}`;
});
after(async()=>{ await new Promise(resolve=>server.close(resolve)); });

async function req(path, body, admin=false) {
  const headers={};
  if (body!==undefined) Object.assign(headers,{Origin:url,'Content-Type':'application/json'});
  if (admin) headers.Cookie=session;
  return fetch(url+path,body===undefined?{headers}:{method:'POST',headers,body:JSON.stringify(body)});
}
async function value(path, body, admin=false, wanted=200) {
  const response=await req(path,body,admin);
  const json=await response.json();
  assert.equal(response.status,wanted,JSON.stringify(json));
  return json;
}
const point=(overrides={})=>({lat:zone.lat,lng:zone.lng,accuracy:3,timestamp:now,...overrides});

function decode(dataUrl) {
  const png=PNG.sync.read(Buffer.from(dataUrl.split(',')[1],'base64'));
  const qr=jsQR(new Uint8ClampedArray(png.data),png.width,png.height);
  assert.ok(qr,'QR dari gambar name tag harus bisa dipindai');
  return qr.data;
}

test('batas periode WIB dan batas waktu scan',()=>{
  assert.equal(workDate(Date.parse('2026-12-15T17:00:00Z')),'2026-12-16');
  assert.deepEqual(periodFor('2026-12-16'),{from:'2026-12-16',to:'2026-12-31'});
  assert.deepEqual(periodFor('2026-01-01',true),{from:'2025-12-16',to:'2025-12-31'});
  assert.equal(periodFor('2028-02-16').to,'2028-02-29');
  assert.deepEqual(periodFor('2028-02-16',false,true),{from:'2028-02-01',to:'2028-02-29'});
  assert.deepEqual(periodFor('2026-01-01',true,true),{from:'2025-12-01',to:'2025-12-31'});
  assert.deepEqual(monthRange('2028-02','second'),{from:'2028-02-16',to:'2028-02-29'});
  assert.deepEqual(monthRange('2027-02','first'),{from:'2027-02-01',to:'2027-02-15'});
  assert.equal(monthRange('2026-13','full'),null);
  assert.equal(nextScan({inAt:base},base+THREE_HOURS-1),'early');
  assert.equal(nextScan({inAt:base},base+THREE_HOURS),'out');
});

test('geofence menolak data lama, posisi di luar, dan GPS dekat batas',()=>{
  assert.equal(locationStatus(zone,point(),base),'inside');
  assert.equal(locationStatus(zone,point({lat:zone.lat+0.003}),base),'outside');
  assert.equal(locationStatus(zone,point({lat:zone.lat+0.00050,accuracy:8}),base),'uncertain');
  assert.equal(locationStatus(zone,point({timestamp:base-31_000}),base),'stale');
});

test('alur pendaftaran, QR, HP bersama, absensi, cek hari ini, dan rekap admin',async()=>{
  assert.equal((await req('/api/admin/state')).status,401);
  assert.equal((await fetch(url+'/')).status,200);
  assert.equal((await fetch(url+'/vendor/jsQR.js')).status,200);
  assert.match((await fetch(url+'/period-rules.js')).headers.get('content-type'),/^text\/javascript/);
  assert.equal((await fetch(url+'/vigu-logo.png')).status,200);
  const names=['Pekerja Uji Satu','Pekerja Uji Dua'];
  const registration={name:names[0],division:'Pisang',photo};
  await value('/api/register',registration,false,404);
  await value('/api/admin/register',registration,false,401);
  const login=await req('/api/admin/login',{password});
  assert.equal(login.status,200);
  session=login.headers.get('set-cookie').split(';')[0];
  for (const name of names)
    assert.equal((await value('/api/admin/register',{...registration,name},true,201)).status,'pending');
  const state=await value('/api/admin/state',undefined,true);
  const ids=names.map(name=>state.people.find(p=>p.name===name).id);
  const two=[];
  for (let i=0;i<ids.length;i++) {
    const id=ids[i], path=`/api/admin/person/${id}`;
    await value(path+'/nametag',undefined,true,409);
    await value(path+'/edit',{mode:'approve',name:names[i],division:'Pisang',bank:''},true,400);
    await value(path+'/edit',{mode:'approve',name:names[i],division:'Pisang',bank:'00'+(123456+i)},true);
    const tag=await value(path+'/nametag',undefined,true);
    assert.equal(decode((await value(path+'/nametag',undefined,true)).qr),decode(tag.qr));
    assert.equal(Object.hasOwn(tag,'bank'),false);
    assert.equal(Object.hasOwn(tag,'pin'),false);
    assert.equal((await req(path+'/photo')).status,401);
    two.push({card:decode(tag.qr),code:tag.code,id});
  }
  const a=two[0], b=two[1];
  assert.deepEqual(await value('/api/check',{card:a.card}),{name:names[0],day:'2026-12-15',inAt:null,outAt:null});
  await value('/api/attendance',{card:a.card,position:point()},false,422);
  await value('/api/admin/office',zone,true);
  await value('/api/attendance',{card:a.card,position:point({lat:zone.lat+0.003})},false,422);
  const scan=async person=>value('/api/attendance',{card:person.card,deviceId:'a'.repeat(32),position:point()});
  const concurrent=await Promise.all([scan(a),scan(a)]);
  assert.deepEqual(concurrent.map(r=>r.action).sort(),['early','in']);
  assert.equal(concurrent.find(r=>r.action==='in').photo,photo);
  assert.equal((await scan(b)).code,b.code);
  now=base+THREE_HOURS-1;
  assert.equal((await scan(a)).action,'early');
  now=base+THREE_HOURS;
  const leaving=await scan(a);
  assert.equal(leaving.action,'out');
  assert.equal(leaving.photo,photo);
  assert.equal((await scan(a)).action,'complete');
  assert.deepEqual(await value('/api/check',{card:a.card}),{name:names[0],day:'2026-12-15',inAt:base,outAt:now});
  assert.equal((await value('/api/check',{card:b.card})).outAt,null);
  await value('/api/admin/correction',{id:b.id,day:'2026-12-15',reason:'Uji waktu keluar',time:'09:59'},true,400);
  await value('/api/admin/correction',{id:b.id,day:'2026-12-15',reason:'Uji waktu keluar',time:'10:00'},true);
  const report=await value('/api/admin/report?from=2026-12-01&to=2026-12-15',undefined,true);
  assert.equal(report.rows.length,2);
  assert.equal(report.rows.find(r=>r.code===b.code).corrected,true);
  assert.deepEqual(report.rows.find(r=>r.code===b.code).activity.in,{owner:names[0],number:1,sameGps:false});
  const csv=await req('/api/admin/attendance.csv?from=2026-12-01&to=2026-12-15',undefined,true);
  assert.equal(csv.status,200);
  assert.ok((await csv.text()).includes('Lengkap · koreksi admin'));
  await value(`/api/admin/person/${a.id}/rotate`,{},true);
  await value('/api/check',{card:a.card},false,404);
  const next=await value(`/api/admin/person/${a.id}/nametag`,undefined,true);
  assert.equal(next.code,a.code);
  assert.equal((await value('/api/check',{card:decode(next.qr)})).outAt,now);
  now=Date.parse('2026-12-16T00:00:00+07:00');
  assert.deepEqual(await value('/api/check',{card:decode(next.qr),previous:true,month:'2026-12',part:'first'}),
    {name:names[0],day:'2026-12-16',inAt:null,outAt:null});
});
