import { readFile, writeFile } from 'node:fs/promises';

const id=process.argv[2];
if (!id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ||
    id==='00000000-0000-0000-0000-000000000000') {
  throw Error('Gunakan UUID database D1 yang sudah dibuat.');
}
const example=await readFile(new URL('../cloudflare/wrangler.example.json',import.meta.url),'utf8');
const config=JSON.parse(example);
config.d1_databases[0].database_id=id;
await writeFile(new URL('../cloudflare/wrangler.local.json',import.meta.url),JSON.stringify(config,null,2)+'\n');
console.log('Konfigurasi lokal Worker siap.');
