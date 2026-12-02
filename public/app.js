import { cloudApi, cloudEnabled, cloudUnconfigured, supabaseEnabled, workerEnabled } from './cloud.js';
import { attendanceMatrix, durationLabel, formatWorkdays, matrixColumns, matrixStates } from './report-export.js';
import { adjacentDay, workDate } from './period-rules.js';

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

export const timeWib = new Intl.DateTimeFormat('en-GB',{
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

export function reportTable(columns) {
  const table=el('table'), thead=el('thead'), headings=el('tr'), tbody=el('tbody');
  for (const title of columns) {
    const header=el('th',title);
    header.scope='col';
    headings.append(header);
  }
  thead.append(headings);
  table.append(thead,tbody);
  return {table,tbody};
}

export function matrixView(report) {
  const {days,people}=attendanceMatrix(report);
  const section=el('section',null,'matrix-view');
  section.append(el('h3','Matriks absensi harian'));
  if (!people.length) {
    section.append(el('p','Belum ada karyawan pada pilihan ini.','muted'));
    return section;
  }
  const legend=el('div',null,'matrix-legend');
  for (const [status,style] of Object.entries(matrixStates)) legend.append(el('span',style.text,'matrix-'+status));
  if (people.some(person=>person.cells.some(cell=>cell.text.endsWith('\n+1'))))
    legend.append(el('span','+1 · Keluar hari berikutnya','matrix-outside'));
  const scroller=el('div',null,'table-scroll matrix-scroll');
  scroller.tabIndex=0;
  scroller.setAttribute('aria-label','Matriks tanggal dan jam absensi');
  const {table,tbody}=reportTable([...matrixColumns,...days.map(d=>`${d.date}\n${d.weekday}`)]);
  table.className='matrix-table';
  for (const person of people) {
    const row=el('tr');
    row.append(el('td',person.code),el('td',person.name),el('td',durationLabel(person.minutes)),el('td',formatWorkdays(person.workdays)));
    for (const [i,cell] of person.cells.entries()) {
      const td=el('td',cell.text,'matrix-'+cell.status);
      td.setAttribute('aria-label',`${formatDay(days[i].day)}, ${matrixStates[cell.status].text}${cell.text.includes(':')?', '+cell.text.replace('\n',' sampai '):''}`);
      row.append(td);
    }
    tbody.append(row);
  }
  scroller.append(table);
  section.append(legend,scroller);
  return section;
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

function attendanceDeviceId() {
  try {
    const key='vigu-absensi-device';
    const existing=localStorage.getItem(key);
    if (existing && /^[a-f0-9]{32}$/.test(existing)) return existing;
    const value=crypto.randomUUID().replaceAll('-','');
    localStorage.setItem(key,value);
    return value;
  } catch { return undefined; }
}

function startPublic() {
  function showServerDay(serverTime) {
    if (!Number.isFinite(serverTime)) return;
    const loaded=performance.now();
    function paint() {
      const time=serverTime+performance.now()-loaded;
      $('today-label').textContent=dayWib.format(time)+' · WIB';
      const midnight=Date.parse(adjacentDay(workDate(time),1)+'T00:00:00+07:00');
      setTimeout(paint,midnight-time+100);
    }
    paint();
  }
  if (!workerEnabled) showServerDay(Date.now());
  if (cloudUnconfigured) {
    $('connection-notice').hidden=false;
    for (const view of document.querySelectorAll('[data-view]')) view.addEventListener('click',event=>{
      event.preventDefault();
      $('connection-notice').focus();
    });
  }

  const video=$('camera'), start=$('start-scan'), result=$('scan-result');
  const switchScanner=$('switch-scanner');
  const canvas=document.createElement('canvas'), context=canvas.getContext('2d',{willReadFrequently:true});
  const pattern=/^TKH1:[A-Za-z0-9_-]{32}$/;
  let stream,timer,generation=0,view='',faceController;
  let faceFirst=false,qrBackup=false,useFace=false,settingsReady=!workerEnabled;

  function stopCamera() {
    ++generation;
    faceController?.abort();
    faceController=undefined;
    clearTimeout(timer);
    stream?.getTracks().forEach(track=>track.stop());
    stream=null;
    video.srcObject=null;
    $('camera-box').hidden=true;
  }
  function clearResult() { result.hidden=true; result.replaceChildren(); }
  function resetScan() {
    stopCamera();
    clearResult();
    start.hidden=false;
    start.disabled=false;
    start.textContent=useFace?'Scan wajah':'Buka kamera';
    $('face-capture').replaceChildren();
    $('face-capture').hidden=true;
    status('scan-status','');
  }
  function chooseScanner(face,openQr) {
    useFace=face;
    resetScan();
    switchScanner.hidden=!qrBackup;
    switchScanner.textContent=useFace?'Pakai QR cadangan':'Kembali ke scan wajah';
    $('scan-kicker').textContent=useFace?'PEMINDAIAN WAJAH':qrBackup?'QR CADANGAN':'PEMINDAIAN QR';
    $('scan-hint').textContent=useFace?(view==='cek'?'Scan wajah untuk melihat absen hari ini.':
      'Scan wajah di area kantor untuk mencatat jam masuk atau keluar.'):
      view==='cek'?'Scan QR name tag untuk melihat jam masuk dan keluar hari ini.':
        'Arahkan kamera ke QR pada name tag. HP harus berada di area absensi.';
    if (!useFace && openQr) openCamera();
  }
  function route() {
    if (!settingsReady) return;
    view=cloudUnconfigured?'':location.hash.slice(1);
    if (view==='keluar-shift') view='absensi';
    $('scan-panel').hidden=!['absensi','cek'].includes(view);
    $('scan-title').textContent=view==='cek'?'Cek Absen':'Absensi';
    for (const link of document.querySelectorAll('[data-view]')) {
      if (link.dataset.view===view) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    }
    chooseScanner(faceFirst,!$('scan-panel').hidden);
    if (!$('scan-panel').hidden) $('scan-panel').scrollIntoView({block:'nearest'});
  }
  const scanNext=()=>chooseScanner(faceFirst,true);
  function scanComplete(data,card) {
    const header=el('div',null,'scan-person'), info=el('div');
    if (data.photo) {
      const photo=el('img',null,'portrait');
      photo.src=data.photo;
      photo.alt='Foto '+data.name;
      header.append(photo);
    }
    info.append(el('span',`${data.code} · ${data.division}`,'eyebrow'),el('h3',data.name));
    header.append(info);
    result.append(header);
    const actions=el('div',null,'action-row');
    if (data.action==='ask-night') {
      result.append(el('p','Apakah Anda masuk shift malam?'));
      actions.append(button('Ya, shift malam',()=>processScan(card,'night',data.shiftDay,data.shiftProof)),
        button('Tidak',()=>processScan(card,'regular',data.shiftDay,data.shiftProof),'outline'),button('Batal',scanNext,'outline'));
    } else {
      const withDate=time=>workDate(time)!==data.day?`${clock(time)} WIB, ${formatDay(workDate(time))}`:`${clock(time)} WIB`;
      const shift=data.nightShift?' shift malam':'';
      const messages={in:`Masuk${shift} ${clock(data.inAt)} WIB tercatat.`,
        started:`Masuk${shift} ${clock(data.inAt)} WIB sudah tercatat.`,
        early:`Masuk ${clock(data.inAt)} WIB tercatat. Jam pulang belum tercatat. Scan pulang setelah jeda minimal 3 jam.`,
        out:`Keluar${shift} ${withDate(data.outAt)} tercatat.`,
        complete:`Sudah absen masuk ${clock(data.inAt)} dan keluar ${withDate(data.outAt)}.`};
      result.append(el('p',data.action==='night-complete'?
        `Keluar shift malam ${withDate(data.outAt)} sudah tercatat.`:messages[data.action]));
      if (data.action==='night-complete') actions.append(button('Mulai shift baru',()=>processScan(card,'regular',data.shiftDay,data.shiftProof),'outline'));
      actions.append(button('Scan berikutnya',scanNext));
    }
    result.append(actions);
    result.hidden=false;
  }
  function showToday(data) {
    const progress=data.inAt==null?'Belum absen masuk hari ini.':data.outAt==null || data.outPreviousShift?
      'Sudah absen masuk. Jam keluar untuk shift ini belum tercatat.':'Absen masuk dan keluar sudah tercatat.';
    const times=el('dl',null,'today-times');
    for (const [label,value] of [['Jam masuk',data.inAt],[data.outPreviousShift?'Jam keluar shift sebelumnya':'Jam keluar',data.outAt]]) {
      const entry=el('div');
      entry.append(el('dt',label),el('dd',value==null?'—':clock(value)+' WIB'));
      times.append(entry);
    }
    result.append(el('span',formatDay(data.day),'eyebrow'),el('h3',data.name),el('p',progress),times,
      button('Scan berikutnya',scanNext,'outline'));
    result.hidden=false;
  }
  const officePosition=()=>positionOnce().catch(()=>{
    throw new Error('Absensi wajib di area kantor. Izinkan akses lokasi, lalu scan ulang.');
  });

  async function processScan(value,shiftChoice,shiftDay,proof) {
    stopCamera();
    const active=generation;
    start.hidden=true;
    clearResult();
    status('scan-status','');
    try {
      if (view==='cek') {
        status('scan-status','Memeriksa absen hari ini…');
        const data=await api('/api/check',{card:value});
        if (active!==generation) return;
        status('scan-status','');
        showToday(data);
        return;
      }
      status('scan-status','Loading…');
      const position=await officePosition();
      if (active!==generation) return;
      const data=await api(proof?'/api/face/shift':'/api/attendance',
        {card:value,position,deviceId:attendanceDeviceId(),shiftChoice,shiftDay,proof});
      if (active!==generation) return;
      status('scan-status','');
      scanComplete(data,value);
    } catch (error) {
      if (active!==generation) return;
      start.hidden=false;
      start.disabled=false;
      start.textContent='Scan ulang';
      status('scan-status',error.message,true);
    }
  }
  async function startFace() {
    resetScan();
    const active=generation;
    const controller=new AbortController();
    faceController=controller;
    const purpose=view==='cek'?'check':'attendance';
    start.hidden=true;
    status('scan-status','Loading…');
    try {
      const position=purpose==='attendance'?await officePosition():undefined;
      if (active!==generation) return;
      const {queuedCapture}=await import('./face-scan.js');
      if (active!==generation) return;
      const host=el('div');
      $('face-capture').hidden=false;
      $('face-capture').replaceChildren(host);
      const data=await queuedCapture({
        host,signal:controller.signal,
        join:()=>api('/api/face/start',{purpose,position}),
        poll:proof=>api('/api/face/queue',{purpose,proof}),
        cancel:proof=>api('/api/face/cancel',{purpose,proof}),
        finish:async (proof,frames)=>{
          const finalPosition=purpose==='attendance'?await officePosition():undefined;
          controller.signal.throwIfAborted();
          return api('/api/face/finish',{purpose,proof,frames,position:finalPosition,deviceId:attendanceDeviceId()});
        },
        status:message=>{if (active===generation) status('scan-status',message);}
      });
      if (active!==generation) return;
      status('scan-status','');
      if (purpose==='check') showToday(data);
      else scanComplete(data);
    } catch(error) {
      if (active!==generation) return;
      start.hidden=false;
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
      if (qr) status('scan-status','Pindai QR pada name tag Absensi Karyawan.',true);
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
  start.addEventListener('click',()=>useFace?startFace():openCamera());
  switchScanner.addEventListener('click',()=>chooseScanner(!useFace,true));
  window.addEventListener('hashchange',route);
  window.addEventListener('pagehide',resetScan);
  window.addEventListener('pageshow',event=>{if(event.persisted) route();});
  if (workerEnabled) api('/api/public').then(data=>{
    showServerDay(Number.isFinite(data.serverTime)?data.serverTime:Date.now());
    qrBackup=data.face?.preferred===true && data.face.ready===true;
    faceFirst=data.face?.required===true || qrBackup;
    if (faceFirst) $('attendance-link-hint').textContent='Scan wajah untuk masuk atau keluar.';
    settingsReady=true;
    route();
  }).catch(()=>{
    $('connection-notice').textContent='Absensi belum tersambung. Muat ulang halaman.';
    $('connection-notice').hidden=false;
  });
  else route();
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
