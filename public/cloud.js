import { cloud } from './cloud-config.js';

export const workerEnabled=cloud.pages && Boolean(cloud.worker);
export const supabaseEnabled=cloud.pages && !workerEnabled && Boolean(cloud.url && cloud.key);
export const cloudEnabled=workerEnabled || supabaseEnabled;
export const cloudUnconfigured=cloud.pages && !cloudEnabled;
let adminToken=null;

const routes={
  '/api/public':'public', '/api/admin/register':'register', '/api/attendance':'scan', '/api/check':'check',
  '/api/admin/state':'state','/api/admin/office':'office','/api/admin/report':'report',
  '/api/admin/correction':'correction'
};
const personRoutes={photo:'photo',edit:'person_edit',nametag:'nametag',rotate:'rotate',deactivate:'deactivate'};

function problem(status,message) { throw Object.assign(new Error(message),{status}); }

async function request(path, data, authenticated=false) {
  if (authenticated && !adminToken) problem(401,'Masuk sebagai admin.');
  const headers={'Content-Type':'application/json', apikey:cloud.key};
  if (authenticated) headers.Authorization='Bearer '+adminToken;
  const response=await fetch(cloud.url+path,{method:'POST',headers,body:JSON.stringify(data)});
  if (response.status===204) return {};
  const value=await response.json();
  if (!response.ok) problem(response.status,response.status===401?'Sesi habis. Masuk lagi.':
    'Layanan belum dapat memproses permintaan.');
  if (value.error) problem(value.status || 400,value.error);
  return value;
}

async function makeNameTag({card,...info}) {
  if (typeof card!=='string' || !/^TKH1:[A-Za-z0-9_-]{32}$/.test(card))
    problem(422,'Kode kartu belum tersedia. Muat ulang data karyawan.');
  const {default:createQr}=await import('./qrcode-library.js');
  const qr=createQr(0,'M');
  qr.addData(card);
  qr.make();
  return {...info,qr:qr.createDataURL(8,32)};
}

async function workerApi(path,payload) {
  const admin=path.startsWith('/api/admin/') && path!=='/api/admin/login';
  if (admin && !adminToken) problem(401,'Masuk sebagai admin.');
  const headers={};
  if (payload!==undefined) headers['Content-Type']='application/json';
  if (admin) headers.Authorization='Bearer '+adminToken;
  const response=await fetch(cloud.worker+path,payload===undefined?{headers}:{
    method:'POST',headers,body:JSON.stringify(payload)
  });
  const value=await response.json();
  if (path==='/api/admin/logout' || response.status===401) adminToken=null;
  if (!response.ok) problem(response.status,value.error||'Layanan belum siap.');
  if (path==='/api/admin/login') {
    if (!value.token) problem(403,'Login gagal.');
    adminToken=value.token;
    return {ok:true};
  }
  if (/\/person\/\d+\/nametag$/.test(path)) return makeNameTag(value);
  if (path==='/api/public' && !Number.isFinite(value.serverTime)) {
    const sentAt=Date.parse(response.headers.get('Date')??'');
    if (Number.isFinite(sentAt)) value.serverTime=sentAt;
  }
  return value;
}

export async function cloudApi(path,payload) {
  if (cloud.worker) return workerApi(path,payload);
  const url=new URL(path,location.origin);
  const route=url.pathname;
  if (route==='/api/admin/login') {
    try {
      const result=await request('/auth/v1/token?grant_type=password',payload);
      if (!result.access_token) problem(403,'Email atau kata sandi salah.');
      adminToken=result.access_token;
      await cloudApi('/api/admin/state');
      return {ok:true};
    } catch (error) {
      adminToken=null;
      problem(error.status||403,'Login gagal. Periksa akun admin atau koneksi.');
    }
  }
  if (route==='/api/admin/logout') {
    try { await request('/auth/v1/logout',{},true); }
    finally { adminToken=null; }
    return {ok:true};
  }
  const person=route.match(/^\/api\/admin\/person\/(\d+)\/(photo|edit|nametag|rotate|deactivate)$/);
  const operation=person?personRoutes[person[2]]:routes[route];
  if (!operation) problem(404,'Halaman tidak ditemukan.');
  const data={...Object.fromEntries(url.searchParams),...payload};
  if (person) data.id=Number(person[1]);
  const result=await request('/rest/v1/rpc/absensi_tkh_v1',{operation,payload:data},route.startsWith('/api/admin/'));
  if (operation==='nametag') return makeNameTag(result);
  return result;
}
