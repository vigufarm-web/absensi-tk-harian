import { cloudApi, cloudEnabled, cloudUnconfigured, supabaseEnabled, workerEnabled } from './cloud.js';

export const $ = id => document.getElementById(id);
export const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};

export async function api(path, payload) {
  if (cloudUnconfigured) {
    if (path === '/api/public') return { divisions:['Pisang','Padi','Infra','GIS','Kantor & Gudang','Keamanan','Lainnya'] };
    if (path === '/api/admin/state') throw Object.assign(new Error('Masuk sebagai admin.'), { status:401 });
    throw new Error('Penyimpanan belum dihubungkan. Pendaftaran dan absensi belum aktif.');
  }
  if (cloudEnabled) return cloudApi(path,payload);
  const response = await fetch(path, payload === undefined ? {} : {
    method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error),{status:response.status});
  return data;
}

export const timeWib = new Intl.DateTimeFormat('id-ID',{
  timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit',hourCycle:'h23'
});
const dayWib = new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',dateStyle:'full'});
const dateWib = new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',dateStyle:'medium'});
const dayValue = day => new Date(day + 'T12:00:00+07:00');
export const formatDay = day => dateWib.format(dayValue(day));
export const clock = value => value == null ? '—' : timeWib.format(value);

export function status(id, text, error = false) {
  const node = $(id);
  node.textContent = text;
  node.classList.toggle('error',error);
}

export function button(text, onClick, cls) {
  const b = el('button',text,cls);
  b.type = 'button';
  b.addEventListener('click',onClick);
  return b;
}

export function positionOnce() {
  return new Promise((resolve,reject) => {
    if (!navigator.geolocation) return reject(new Error('Browser atau alamat halaman ini tidak mendukung GPS.'));
    navigator.geolocation.getCurrentPosition(
      p => resolve({lat:p.coords.latitude,lng:p.coords.longitude,accuracy:p.coords.accuracy,timestamp:p.timestamp}),
      () => reject(new Error('GPS gagal dibaca. Izinkan lokasi dan coba lagi di area terbuka.')),
      { enableHighAccuracy:true, maximumAge:0, timeout:15000 }
    );
  });
}

async function photoFor(file) {
  if (!file || file.size > 20 * 1024 * 1024) throw Error('Ambil foto berukuran maksimal 20 MB.');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1,760/Math.max(image.width,image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle='#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(image,0,0,canvas.width,canvas.height);
    return canvas.toDataURL('image/jpeg',0.82);
  } finally { URL.revokeObjectURL(url); }
}

function startPublic() {
  $('today-label').textContent = dayWib.format(Date.now()) + ' · WIB';
  api('/api/public').then(config=>{
    for (const d of config.divisions) $('reg-division').add(new Option(d,d));
  }).catch(error=>status('register-status',error.message,true));

  const register = $('register');
  if (cloudUnconfigured) {
    $('connection-notice').hidden=false;
    for (const view of document.querySelectorAll('[data-view]')) view.addEventListener('click',event=>{
      event.preventDefault();
      $('connection-notice').focus();
    });
  }
  register.elements.photo.addEventListener('change',async ()=>{
    const file=register.elements.photo.files[0];
    $('photo-preview').hidden=true;
    $('photo-preview').removeAttribute('src');
    if (file) try {
      const photo=await photoFor(file);
      if (register.elements.photo.files[0]!==file) return;
      $('photo-preview').src=photo;
      $('photo-preview').hidden=false;
      status('register-status','');
    } catch { status('register-status','Foto tidak bisa dibaca. Ambil ulang.',true); }
  });
  register.addEventListener('submit',async event=>{
    event.preventDefault();
    const submit=event.submitter;
    submit.disabled=true;
    status('register-status','Mengirim pendaftaran…');
    try {
      const photo=await photoFor(register.elements.photo.files[0]);
      const r=await api('/api/register',{name:register.elements.name.value,division:register.elements.division.value,photo});
      register.reset();
      $('photo-preview').hidden=true;
      $('photo-preview').removeAttribute('src');
      status('register-status',`Pendaftaran ${r.registration} terkirim. Menunggu verifikasi admin.`);
    } catch (error) { status('register-status',error.message,true); }
    finally { submit.disabled=false; }
  });

  const video=$('camera'), start=$('start-scan'), pin=$('pin-form'), result=$('scan-result');
  const canvas=document.createElement('canvas'), context=canvas.getContext('2d',{willReadFrequently:true});
  const pattern=/^TKH1:[A-Za-z0-9_-]{32}$/;
  let stream, timer, generation=0, view='', card=null;

  function stopCamera() {
    ++generation;
    clearTimeout(timer);
    stream?.getTracks().forEach(track=>track.stop());
    stream=null;
    video.srcObject=null;
    $('camera-box').hidden=true;
  }
  function clearResult() { result.hidden=true; result.replaceChildren(); }
  function resetScan() {
    stopCamera();
    card=null;
    clearResult();
    pin.reset();
    pin.hidden=true;
    start.hidden=false;
    start.disabled=false;
    start.textContent='Buka kamera';
    status('scan-status','');
  }
  function route() {
    view=cloudUnconfigured?'':location.hash.slice(1);
    resetScan();
    $('daftar-panel').hidden=view!=='daftar';
    $('scan-panel').hidden=!['absensi','cek'].includes(view);
    $('scan-title').textContent=view==='cek'?'Cek Absen':'Absensi';
    $('scan-hint').textContent=view==='cek'?
      'Scan QR name tag, lalu masukkan PIN Cek Absen.' : 'Arahkan kamera ke QR pada name tag. HP harus berada di area absensi.';
    for (const link of document.querySelectorAll('[data-view]')) {
      if (link.dataset.view===view) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    }
    const panel=view==='daftar'?$('daftar-panel'):!$('scan-panel').hidden?$('scan-panel'):null;
    panel?.scrollIntoView({block:'nearest'});
    if (['absensi','cek'].includes(view)) openCamera();
  }
  function scanComplete(data) {
    const messages={ in:`Masuk ${clock(data.inAt)} WIB tercatat.`,
      early:`Sudah absen masuk ${clock(data.inAt)} WIB. Absen keluar mulai ${clock(data.earliest)} WIB.`,
      out:`Keluar ${clock(data.outAt)} WIB tercatat.`,
      complete:`Sudah absen masuk ${clock(data.inAt)} dan keluar ${clock(data.outAt)} WIB.` };
    result.append(el('span',`${data.code} · ${data.division}`,'eyebrow'),
      el('h3',data.name),el('p',messages[data.action]),
      button('Scan berikutnya',()=>{resetScan();openCamera();}));
    result.hidden=false;
  }
  async function processScan(value) {
    stopCamera();
    const active=generation;
    start.hidden=true;
    status('scan-status','');
    if (view==='cek') {
      card=value;
      pin.hidden=false;
      pin.elements.pin.focus();
      return;
    }
    try {
      status('scan-status','Memeriksa lokasi GPS…');
      const position=await positionOnce();
      if (active!==generation) return;
      status('scan-status','Mencatat absensi…');
      const data=await api('/api/attendance',{card:value,position});
      if (active!==generation) return;
      status('scan-status','');
      scanComplete(data);
    } catch (error) {
      if (active!==generation) return;
      start.hidden=false;
      start.disabled=false;
      start.textContent='Scan ulang';
      status('scan-status',error.message,true);
    }
  }
  function frame(active) {
    if (active!==generation) return;
    if (video.readyState>=2 && video.videoWidth) {
      const scale=Math.min(1,550/video.videoWidth);
      canvas.width=Math.round(video.videoWidth*scale);
      canvas.height=Math.round(video.videoHeight*scale);
      context.drawImage(video,0,0,canvas.width,canvas.height);
      const pixels=context.getImageData(0,0,canvas.width,canvas.height);
      const qr=window.jsQR(pixels.data,pixels.width,pixels.height,{inversionAttempts:'dontInvert'})?.data;
      if (qr && pattern.test(qr)) { processScan(qr); return; }
      if (qr) status('scan-status','QR ini bukan name tag Absensi TK Harian.',true);
    }
    timer=setTimeout(()=>frame(active),140);
  }
  async function openCamera() {
    stopCamera();
    const active=generation;
    start.disabled=true;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.jsQR)
        throw Error('Kamera belum tersedia. Buka link HTTPS di browser HP dan izinkan kamera.');
      const next=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
      if (active!==generation) { next.getTracks().forEach(track=>track.stop()); return; }
      stream=next;
      video.srcObject=stream;
      $('camera-box').hidden=false;
      await video.play();
      if (active!==generation) return;
      start.hidden=true;
      status('scan-status','Arahkan kamera ke name tag.');
      frame(active);
    } catch {
      if (active!==generation) return;
      stopCamera();
      start.disabled=false;
      status('scan-status','Kamera belum terbuka. Izinkan kamera di browser, lalu tekan Buka kamera.',true);
    }
  }
  pin.addEventListener('submit',async event=>{
    event.preventDefault();
    const active=generation, selected=card, submit=event.submitter;
    submit.disabled=true;
    status('scan-status','Membuka rekap…');
    try {
      const r=await api('/api/check',{card:selected,pin:pin.elements.pin.value,previous:pin.elements.period.value==='previous'});
      if (active!==generation) return;
      clearResult();
      const head=el('div',null,'result-head');
      if (r.photo) {
        const photo=el('img',null,'portrait');
        photo.src=r.photo;
        photo.alt='Foto profil';
        head.append(photo);
      }
      const info=el('div');
      info.append(el('span',`${r.code} · ${r.division}`,'eyebrow'),el('h3',r.name),
        el('p',`Periode ${formatDay(r.from)} – ${formatDay(r.to)}`));
      head.append(info);
      const totals=el('div',null,'metric-grid');
      for (const [n,label] of [[r.days,'Hari hadir'],[r.incomplete,'Belum lengkap']]) {
        const metric=el('div',null,'metric');
        metric.append(el('strong',n),el('span',label));
        totals.append(metric);
      }
      const rows=el('ul',null,'days');
      for (const row of r.rows) {
        const item=el('li');
        item.append(el('strong',formatDay(row.day)),el('span',`${clock(row.inAt)} masuk · ${row.complete?clock(row.outAt)+' keluar':'Belum lengkap'}`));
        rows.append(item);
      }
      if (!r.rows.length) rows.append(el('li','Belum ada absensi pada periode ini.'));
      result.append(head,totals,rows,button('Tutup hasil',resetScan,'outline'));
      result.hidden=false;
      pin.reset();
      pin.hidden=true;
      card=null;
      status('scan-status','');
    } catch(error) {
      if (active===generation) status('scan-status',error.message,true);
    } finally { submit.disabled=false; }
  });
  start.addEventListener('click',openCamera);
  window.addEventListener('hashchange',route);
  window.addEventListener('pagehide',resetScan);
  window.addEventListener('pageshow',event=>{if(event.persisted) route();});
  route();
}

if (document.body.dataset.page==='admin' || location.pathname==='/admin') {
  if (cloudUnconfigured) $('cloud-admin-notice').hidden=false;
  if (supabaseEnabled) { $('login-email').hidden=false; $('login-email').querySelector('input').required=true; }
  if (workerEnabled) { $('login-username').hidden=false; $('login-username').querySelector('input').required=true; }
  $('public-app').hidden=true;
  $('admin-app').hidden=false;
  $('admin-link').textContent='Beranda';
  $('admin-link').href=document.body.dataset.page==='admin'?'../':'/';
  import('./admin.js').then(module=>module.startAdmin());
} else startPublic();
