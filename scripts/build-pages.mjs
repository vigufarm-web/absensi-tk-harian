import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const out=process.env.ATTENDANCE_BUILD_DIR??'dist';
const url=String(process.env.SUPABASE_PROJECT_URL??'').trim().replace(/\/$/,'');
const key=String(process.env.SUPABASE_PUBLISHABLE_KEY??'').trim();
const worker=String(process.env.CLOUDFLARE_API_URL??'').trim().replace(/\/$/,'');
if (worker && !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(worker)) throw new Error('URL Cloudflare Worker tidak valid.');
if (worker && (url||key)) throw new Error('Pilih satu penyimpanan backend.');
if (Boolean(url)!==Boolean(key)) throw new Error('Isi URL proyek dan publishable key bersama.');
if (url && !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(url)) throw new Error('URL proyek Supabase tidak valid.');
if (key && !/^sb_publishable_[A-Za-z0-9_-]{16,}$/.test(key)) throw new Error('Gunakan publishable key. Secret key dilarang.');
await mkdir(out+'/vendor',{recursive:true});
await mkdir(out+'/admin',{recursive:true});
const mediaPipe='node_modules/@mediapipe/tasks-vision';
const vendorPath=out+'/vendor/mediapipe';
const modelPath='data/face-models/face_landmarker.task';
const modelChecksum='64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff';
const hasModel=bytes=>bytes && createHash('sha256').update(bytes).digest('hex')===modelChecksum;
let model=await readFile(modelPath).catch(error=>{if(error.code!=='ENOENT') throw error;});
if (!hasModel(model)) {
  const modelUrl='https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
  const response=await fetch(modelUrl,{signal:AbortSignal.timeout(30_000)});
  if (!response.ok) throw Error(`Model deteksi arah wajah gagal diunduh (${response.status}).`);
  model=Buffer.from(await response.arrayBuffer());
  if (!hasModel(model)) throw Error('Checksum model deteksi arah wajah berbeda.');
  await mkdir('data/face-models',{recursive:true});
  await writeFile(modelPath,model);
}
await mkdir(vendorPath,{recursive:true});
await cp(mediaPipe+'/vision_bundle.mjs',vendorPath+'/vision.js');
await cp(mediaPipe+'/wasm',vendorPath+'/wasm',{recursive:true});
await writeFile(vendorPath+'/face_landmarker.task',model);
await cp('scripts/mediapipe-LICENSE.txt',vendorPath+'/LICENSE.txt');
const assets=new Map();
for (const file of ['style.css','app.js','admin.js','cloud.js','period-controls.js','report-export.js','face-scan.js','vigu-logo.png'])
  assets.set(file,await readFile('public/'+file));
assets.set('period-rules.js',await readFile('cloudflare/rules.mjs'));
assets.set('qrcode-library.js',await readFile('node_modules/qrcode-generator/dist/qrcode.mjs'));
assets.set('cloud-config.js',`export const cloud = ${JSON.stringify({pages:true,url,key,worker})};\n`);
const assetHash=createHash('sha256');
for (const [file,content] of assets) assetHash.update(file+'\0').update(content).update('\0');
const assetDir='assets/'+assetHash.digest('hex').slice(0,16);
await mkdir(out+'/'+assetDir,{recursive:true});
for (const [file,content] of assets) {
  await writeFile(out+'/'+assetDir+'/'+file,content);
  await writeFile(out+'/'+file,content);
}
for (const file of ['leaflet.css','leaflet.js','images']) await cp('node_modules/leaflet/dist/'+file,out+'/vendor/'+file,{recursive:true});
await cp('node_modules/jsqr/dist/jsQR.js',out+'/vendor/jsQR.js');
for (const [name,file,license] of [
  ['exceljs','exceljs.min.js','LICENSE'],
  ['jspdf','jspdf.umd.min.js','LICENSE'],
  ['jspdf-autotable','jspdf.plugin.autotable.min.js','LICENSE.txt']
]) {
  await cp(`node_modules/${name}/dist/${file}`,`${out}/vendor/${file}`);
  await cp(`node_modules/${name}/${license}`,`${out}/vendor/${name}-LICENSE.txt`);
}
for (const [packageName,file] of [['jsqr','LICENSE'],['leaflet','LICENSE']])
  await cp(`node_modules/${packageName}/${file}`,`${out}/vendor/${packageName}-LICENSE.txt`);
await cp('scripts/qrcode-generator-LICENSE.txt',out+'/vendor/qrcode-generator-LICENSE.txt');
await writeFile(out+'/.nojekyll','');
const html=await readFile('public/index.html','utf8');
const buildPage=admin=>{
  const prefix=admin?'../':'./';
  const backend=worker||url;
  const csp=`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'${backend?' '+backend:''}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.tile.openstreetmap.org; media-src 'self' blob:; base-uri 'none'; form-action 'self'`;
  return html.replace('<meta charset="utf-8">',`<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`)
    .replace('<body>',admin?'<body data-page="admin">':'<body data-page="home">')
    .replaceAll(/\b(src|href)="\/(vendor\/[^"]+|style\.css|app\.js|vigu-logo\.png)"/g,(_,attr,file)=>{
      const folder=assets.has(file)?assetDir+'/':'';
      return `${attr}="${prefix}${folder}${file}"`;
    })
    .replaceAll('href="/"',`href="${prefix}"`)
    .replace('href="/admin"',`href="${prefix}admin/"`);
};
await writeFile(out+'/index.html',buildPage(false));
await writeFile(out+'/admin/index.html',buildPage(true));
console.log('GitHub Pages siap: '+(url||worker?'konfigurasi penyimpanan tersedia.':'mode pratinjau, database belum disetel.'));
