import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { makeWorker } from '../cloudflare/worker.mjs';

const repo=fileURLToPath(new URL('../',import.meta.url));
const folder=resolve(repo,process.env.ATTENDANCE_BUILD_DIR??'dist');
const port=Number(process.env.FACE_PREVIEW_PORT??4355);
const enginePort=Number(process.env.FACE_ENGINE_PORT??7486);
const origin=`http://127.0.0.1:${port}`;
const engineOrigin=`http://127.0.0.1:${enginePort}`;
const engineName='https://face-engine-preview.invalid';
const token=randomBytes(32).toString('hex');
const masterKey=randomBytes(32).toString('hex');
const password=process.env.FACE_PREVIEW_ADMIN_PASSWORD;
if (!password || password.length<12) throw Error('Isi FACE_PREVIEW_ADMIN_PASSWORD dengan minimal 12 karakter.');
delete process.env.FACE_PREVIEW_ADMIN_PASSWORD;
const temporary=await mkdtemp(join(tmpdir(),'vigu-face-preview-'));
const templateFile=join(temporary,'templates.sqlite');
const python=process.env.FACE_PYTHON ||
  resolve(repo,process.platform==='win32'?'data/face-venv/Scripts/python.exe':'data/face-venv/bin/python');
const engine=spawn(python,[resolve(repo,'face-engine/server.py')],{
  cwd:repo,stdio:['ignore','pipe','inherit'],windowsHide:true,
  env:{...process.env,FACE_ENGINE_PORT:String(enginePort),FACE_ENGINE_TOKEN:token,
    FACE_TEMPLATE_KEY:masterKey,FACE_TEMPLATE_FILE:templateFile}
});

const db=new DatabaseSync(':memory:');
for (const name of ['0001_attendance','0002_scan_activity','0003_night_shift','0004_face_scan','0005_face_queue']) {
  db.exec(readFileSync(resolve(repo,`cloudflare/migrations/${name}.sql`),'utf8'));
}
db.prepare("INSERT INTO people(name,division,photo,registered_at,status) VALUES('Karyawan Uji Lokal','Kantor & Gudang','',?,'active')")
  .run(Date.now());

const WORKER_DB={
  prepare(sql) {
    const statement=db.prepare(sql);
    const bound=(args=[])=>({
      bind:(...params)=>bound(params),
      first:async()=>statement.get(...args)??null,
      all:async()=>({results:statement.all(...args)}),
      run:async()=>({meta:{changes:statement.run(...args).changes}}),
      batchResult:()=>({results:statement.all(...args),meta:{changes:db.prepare('SELECT changes() AS n').get().n}})
    });
    return bound();
  },
  async batch(statements) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const results=statements.map(statement=>statement.batchResult());
      db.exec('COMMIT');
      return results;
    } catch(error) { db.exec('ROLLBACK'); throw error; }
  }
};
const env={APP_ORIGIN:origin,ABSENSI_DB:WORKER_DB,ADMIN_PASSWORD:password,PIN_SECRET:randomBytes(32).toString('hex'),
  FACE_MODE:'preferred',FACE_ENGINE_URL:engineName,FACE_ENGINE_TOKEN:token};
const worker=makeWorker(Date.now,(url,options)=>{
  const endpoint=new URL(url);
  if (endpoint.origin!==engineName) throw Error('Alamat mesin bukan milik pratinjau.');
  return fetch(engineOrigin+endpoint.pathname,options);
});
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8',
  '.png':'image/png','.svg':'image/svg+xml','.wasm':'application/wasm'};
const server=createServer(async (req,res)=>{
  res.setHeader('Cache-Control','no-store');
  try {
    const path=new URL(req.url,origin).pathname;
    if (path.startsWith('/api/')) {
      const response=await worker.fetch(new Request(origin+req.url,{
        method:req.method,headers:req.headers,
        ...(req.method==='POST'?{body:Readable.toWeb(req),duplex:'half'}:{})
      }),env);
      res.writeHead(response.status,Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    const target=resolve(folder,'.'+decodeURIComponent(path)+(path.endsWith('/')?'index.html':''));
    if (!target.startsWith(folder+sep)) { res.writeHead(404).end(); return; }
    let bytes=await readFile(target);
    if (path.endsWith('/cloud-config.js')) bytes=Buffer.from(`export const cloud={pages:true,worker:${JSON.stringify(origin)}};`);
    if (extname(target)==='.html') bytes=Buffer.from(bytes.toString().replace('<main id="public-app">',
      '<main id="public-app"><p class="panel">Uji lokal. Gunakan Cek Absen. Data uji tidak tersambung ke aplikasi kantor.</p>'));
    res.writeHead(200,{'Content-Type':types[extname(target)]??'application/octet-stream'}).end(bytes);
  } catch { res.writeHead(404).end(); }
});

let listening=false;
let stopped=false;
async function stop(code) {
  if (stopped) return;
  stopped=true;
  server.close();
  if (engine.exitCode===null && engine.pid) {
    await new Promise(resolve=>{engine.once('exit',resolve);engine.kill();});
  }
  db.close();
  await rm(templateFile,{force:true});
  await rmdir(dirname(templateFile));
  process.exit(code);
}
process.on('SIGINT',()=>stop(0));
process.on('SIGTERM',()=>stop(0));
engine.on('error',error=>{console.error(error.message);stop(1);});
engine.on('exit',()=>{if (!stopped) stop(1);});
engine.stdout.on('data',chunk=>{
  if (listening || !chunk.toString().includes('Pemroses wajah berjalan')) return;
  listening=true;
  server.listen(port,'127.0.0.1',()=>console.log(`Uji lokal siap di ${origin}/admin/ | Admin OJORA`));
});
server.on('error',error=>{console.error(error.message);stop(1);});
