import { readFile } from 'node:fs/promises';

const dry=process.argv.includes('--dry-run');
const account=process.env.CLOUDFLARE_ACCOUNT_ID;
const credential=process.env.CLOUDFLARE_API_TOKEN;
if (!dry && (!/^[a-f0-9]{32}$/i.test(account??'') || !credential)) {
  throw Error('CLOUDFLARE_ACCOUNT_ID dan CLOUDFLARE_API_TOKEN diperlukan.');
}
const file=dry?'wrangler.example.json':'wrangler.local.json';
const config=JSON.parse(await readFile(new URL('../cloudflare/'+file,import.meta.url),'utf8'));
const databases=config.d1_databases;
const slots=new Set(databases.map(item=>item.binding));
if (databases.length>5 || slots.size!==databases.length || !slots.has('ABSENSI_DB') ||
    databases.some(item=>!/^ABSENSI_(DB|ARCHIVE_[1-4])$/.test(item.binding)) ||
    new Set(databases.map(item=>item.database_id)).size!==databases.length)
  throw Error('Gunakan satu ABSENSI_DB dan maksimal empat binding ABSENSI_ARCHIVE yang berbeda.');
const parts=new FormData();
const metadata={
  main_module:'worker.mjs',
  compatibility_date:config.compatibility_date,
  keep_bindings:['secret_text'],
  bindings:[
    ...databases.map(({binding,database_id})=>({type:'d1',name:binding,id:database_id})),
    ...Object.entries(config.vars).map(([name,text])=>({type:'plain_text',name,text}))
  ]
};
parts.set('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}),'metadata.json');
for (const module of ['worker.mjs','rules.mjs','face.mjs','reports.mjs']) {
  const source=await readFile(new URL('../cloudflare/'+module,import.meta.url));
  parts.set(module,new Blob([source],{type:'application/javascript+module'}),module);
}
if (dry) {
  console.log('Upload Worker siap: '+[...parts.keys()].join(', '));
} else {
  const url=`https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${config.name}`;
  const Authorization='Bearer '+credential;
  async function call(path,method,body,contentType) {
    const response=await fetch(path,{method,body,headers:contentType?
      {Authorization,'Content-Type':contentType}:{Authorization}});
    const json=await response.json();
    if (!response.ok || !json.success) {
      const message=json.errors?.map(x=>x.message).join(', ') || response.status;
      throw Error('Cloudflare menolak publikasi: '+message);
    }
    return json.result;
  }
  const subdomain=await call(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/subdomain`,'GET');
  if (!subdomain.subdomain) throw Error('Aktifkan subdomain workers.dev gratis di dashboard Cloudflare.');
  await call(url,'PUT',parts);
  await call(url+'/subdomain','POST',JSON.stringify({enabled:true,previews_enabled:false}),'application/json');
  console.log(`https://${config.name}.${subdomain.subdomain}.workers.dev`);
}
