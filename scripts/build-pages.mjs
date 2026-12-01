import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const out='dist';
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
const assets=new Map();
for (const file of ['style.css','app.js','admin.js','cloud.js']) assets.set(file,await readFile('public/'+file));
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
await cp('node_modules/qrcode-generator/dist/qrcode.js',out+'/vendor/qrcode.js');
for (const [packageName,file] of [['jsqr','LICENSE'],['leaflet','LICENSE']])
  await cp(`node_modules/${packageName}/${file}`,`${out}/vendor/${packageName}-LICENSE.txt`);
await cp('scripts/qrcode-generator-LICENSE.txt',out+'/vendor/qrcode-generator-LICENSE.txt');
await writeFile(out+'/.nojekyll','');
const html=await readFile('public/index.html','utf8');
const buildPage=admin=>{
  const prefix=admin?'../':'./';
  const backend=worker||url;
  const csp=`default-src 'self'; script-src 'self'; connect-src 'self'${backend?' '+backend:''}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.tile.openstreetmap.org; media-src 'self' blob:; base-uri 'none'; form-action 'self'`;
  return html.replace('<meta charset="utf-8">',`<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`)
    .replace('<body>',admin?'<body data-page="admin">':'<body data-page="home">')
    .replaceAll(/\b(src|href)="\/(vendor\/[^"]+|style\.css|app\.js)"/g,(_,attr,file)=>{
      const folder=assets.has(file)?assetDir+'/':'';
      return `${attr}="${prefix}${folder}${file}"`;
    })
    .replace('<script type="module"',`<script src="${prefix}vendor/qrcode.js" defer></script>\n  <script type="module"`)
    .replaceAll('href="/"',`href="${prefix}"`)
    .replace('href="/admin"',`href="${prefix}admin/"`);
};
await writeFile(out+'/index.html',buildPage(false));
await writeFile(out+'/admin/index.html',buildPage(true));
console.log('GitHub Pages siap: '+(url||worker?'konfigurasi penyimpanan tersedia.':'mode pratinjau, database belum disetel.'));
