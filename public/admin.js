import { $,api,attendanceCells,attendanceColumns,button,clock,downloadCsv,el,formatDay,positionOnce,status } from './app.js';
import { cloudEnabled, supabaseEnabled, workerEnabled } from './cloud.js';

const labels={pending:'Menunggu verifikasi',active:'Aktif',returned:'Dikembalikan',inactive:'Nonaktif'};
const close = dialog => button('Tutup',() => dialog.close(),'outline');

function field(text, input) {
  const label=el('label',text);
  label.append(input);
  return label;
}
function input(name,value='',type='text') {
  const node=el('input');
  Object.assign(node,{name,value,type});
  return node;
}
function submit(text,mode) {
  const b=el('button',text);
  b.type='submit';
  b.value=mode;
  return b;
}
function metrics(container, values) {
  container.replaceChildren();
  for (const [number,label] of values) {
    const metric=el('div',null,'metric');
    metric.append(el('strong',number),el('span',label));
    container.append(metric);
  }
}

async function photoFor(file) {
  if (!file) throw Error('Ambil atau pilih foto karyawan.');
  const url=URL.createObjectURL(file);
  try {
    const image=new Image();
    image.src=url;
    try { await image.decode(); }
    catch { throw Error('Foto tidak bisa dibaca. Pilih foto lain.'); }
    const canvas=document.createElement('canvas');
    const ctx=canvas.getContext('2d');
    for (const size of [384,288,224,160]) {
      const scale=Math.min(1,size/Math.max(image.width,image.height));
      canvas.width=Math.max(1,Math.round(image.width*scale));
      canvas.height=Math.max(1,Math.round(image.height*scale));
      ctx.fillStyle='#fff';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(image,0,0,canvas.width,canvas.height);
      for (const quality of [0.72,0.55,0.4]) {
        const photo=canvas.toDataURL('image/jpeg',quality);
        if (photo.startsWith('data:image/jpeg;base64,') && photo.length<=32*1024+23) return photo;
      }
    }
    throw Error('Foto tidak bisa diproses di browser ini. Ambil atau pilih foto lain.');
  } finally { URL.revokeObjectURL(url); }
}

export async function startAdmin() {
  let state=null, rows=[], previewRange=null, reportVersion=0, map, circle, pin, locationDot, accuracyCircle;
  const officeForm=$('office-form'), reportForm=$('report-form'), login=$('login'), search=$('people-search');
  const {lat:officeLat,lng:officeLng,radius:officeRadius,radiusSlider}=officeForm.elements;
  const officeGps=$('find-office'), officeSave=$('save-office');
  let officeBusy=false;
  const personDialog=$('person-dialog'), tagDialog=$('tag-dialog'), correctionDialog=$('correction-dialog');
  const registerDialog=$('register-dialog'), register=$('register'), preview=$('photo-preview');
  const closeRegister=$('close-register');
  const photoInputs=[register.elements.cameraPhoto,register.elements.photo];
  let selectedPhoto=null, compressedPhoto=null;
  const alert = (message,error=false)=>status('admin-status',message,error);
  const reportFilter=$('report-status-filter'), divisionFilter=$('report-division');
  const monthSelect=reportForm.elements.month;

  function setReportMonth() {
    if (!monthSelect.value) return;
    const [year,month]=monthSelect.value.split('-').map(Number);
    reportForm.elements.from.value=monthSelect.value+'-01';
    reportForm.elements.to.value=monthSelect.value+'-'+new Date(Date.UTC(year,month,0)).getUTCDate();
  }

  async function load() {
    state=await api('/api/admin/state');
    $('admin-dashboard').hidden=false;
    $('login-panel').hidden=true;
    $('logout').hidden=false;
    if (!monthSelect.options.length) {
      const [year,month]=state.today.split('-').map(Number);
      const formatter=new Intl.DateTimeFormat('id-ID',{month:'long',year:'numeric',timeZone:'UTC'});
      for (let offset=0;offset<12;offset++) {
        const date=new Date(Date.UTC(year,month-1-offset,1));
        monthSelect.add(new Option(formatter.format(date),date.toISOString().slice(0,7)));
      }
      monthSelect.add(new Option('Rentang tanggal',''));
      setReportMonth();
      for (const name of state.divisions) {
        divisionFilter.add(new Option(name,name));
        register.elements.division.add(new Option(name,name));
      }
    }
    if (state.office && !officeBusy) setOfficeFields(state.office);
    drawPeople();
  }
  function noticeError(error) {
    if (error.status===401) {
      $('admin-dashboard').hidden=true;
      $('login-panel').hidden=false;
      $('logout').hidden=true;
      for (const dialog of [registerDialog,personDialog,tagDialog,correctionDialog]) if(dialog.open) dialog.close();
      status('login-status','Sesi habis. Silakan masuk lagi.',true);
    } else alert(error.message,true);
  }
  login.addEventListener('submit',async event=>{
    event.preventDefault();
    const b=event.submitter;
    b.disabled=true;
    status('login-status','Memeriksa…');
    try {
      const credentials={password:login.elements.password.value};
      if (workerEnabled) credentials.username=login.elements.username.value;
      if (supabaseEnabled) credentials.email=login.elements.email.value;
      await api('/api/admin/login',credentials);
      login.reset();
      await load();
      status('login-status','');
    } catch(error) { status('login-status',error.message,true); }
    finally { b.disabled=false; }
  });
  $('logout').addEventListener('click',async ()=>{
    try { await api('/api/admin/logout',{}); location.reload(); }
    catch(error) { noticeError(error); }
  });
  $('refresh-people').addEventListener('click',async ()=>{
    try { await load(); alert('Daftar karyawan dimuat ulang.'); } catch(error) { noticeError(error); }
  });
  $('add-person').addEventListener('click',()=>registerDialog.showModal());
  closeRegister.addEventListener('click',()=>registerDialog.close());
  registerDialog.addEventListener('cancel',event=>{
    if (closeRegister.disabled) event.preventDefault();
  });
  for (const picker of photoInputs) picker.addEventListener('change',async ()=>{
    const file=picker.files[0];
    if (!file) return;
    for (const other of photoInputs) if (other!==picker) other.value='';
    selectedPhoto=file;
    compressedPhoto=photoFor(file);
    preview.hidden=true;
    preview.removeAttribute('src');
    status('register-status','Memperkecil foto…');
    try {
      const photo=await compressedPhoto;
      if (selectedPhoto!==file) return;
      preview.src=photo;
      preview.hidden=false;
      status('register-status','');
    } catch (error) {
      if (selectedPhoto===file) status('register-status',error.message,true);
    }
  });
  register.addEventListener('submit',async event=>{
    event.preventDefault();
    const submit=event.submitter;
    submit.disabled=closeRegister.disabled=true;
    for (const picker of photoInputs) picker.disabled=true;
    status('register-status','Menyimpan pendaftaran…');
    try {
      const {name,division}=register.elements;
      if (!selectedPhoto) throw Error('Ambil atau pilih foto karyawan.');
      const result=await api('/api/admin/register',{name:name.value,division:division.value,photo:await compressedPhoto});
      register.reset();
      selectedPhoto=compressedPhoto=null;
      preview.hidden=true;
      preview.removeAttribute('src');
      status('register-status','');
      registerDialog.close();
      search.value='';
      $('people-filter').value='pending';
      const saved=`Pendaftaran ${result.registration} tersimpan dan siap diverifikasi.`;
      try {
        await load();
        alert(saved);
        const person=state.people.find(p=>p.id===result.id && p.status==='pending');
        if (person) editPerson(person);
      }
      catch (error) {
        if (error.status===401) noticeError(error);
        else alert(`${saved} Muat ulang daftar karyawan.`,true);
      }
    } catch (error) {
      if (error.status===401) noticeError(error);
      else status('register-status',error.message,true);
    } finally {
      submit.disabled=closeRegister.disabled=false;
      for (const picker of photoInputs) picker.disabled=false;
    }
  });
  search.addEventListener('input',drawPeople);
  $('people-filter').addEventListener('change',drawPeople);
  for (const tab of document.querySelectorAll('[data-admin]')) tab.addEventListener('click',()=>{
    for (const other of document.querySelectorAll('[data-admin]')) {
      const selected=other===tab;
      other.setAttribute('aria-pressed',String(selected));
      $(other.dataset.admin+'-pane').hidden=!selected;
    }
    alert('');
    if (tab.dataset.admin==='office') showMap();
    if (tab.dataset.admin==='reports' && !previewRange) loadReport();
  });

  function drawPeople() {
    if (!state) return;
    metrics($('people-count'),[
      [state.people.filter(p=>p.status==='pending').length,'Menunggu verifikasi'],
      [state.people.filter(p=>p.status==='active').length,'Aktif']
    ]);
    const list=$('people-list');
    list.replaceChildren();
    const filter=$('people-filter').value, query=search.value.trim().toLowerCase();
    const selected=state.people.filter(p=>(filter==='all'||p.status===filter) &&
      `${p.name} ${p.code} ${p.division}`.toLowerCase().includes(query));
    if (!selected.length) list.append(el('p','Belum ada karyawan pada daftar ini.','muted'));
    for (const p of selected) {
      const row=el('article',null,'person-row');
      const info=el('div');
      info.append(el('h3',p.name),el('p',`${p.code} · ${p.division}`,'muted'));
      const actions=el('div',null,'action-row');
      const badge=el('span',labels[p.status],`badge ${p.status}`);
      actions.append(badge,button(p.status==='pending'?'Periksa':'Buka data',()=>editPerson(p),'outline'));
      if (p.status==='active') actions.append(button('Name tag',()=>showTag(p.id).catch(noticeError)));
      row.append(info,actions);
      list.append(row);
    }
  }

  function editPerson(p) {
    const host=$('person-content');
    host.replaceChildren();
    const head=el('div',null,'section-head');
    head.append(el('h2',p.status==='pending'?'Verifikasi pendaftaran':'Data karyawan'),close(personDialog));
    const photo=el('img',null,'portrait');
    const photoPath=`/api/admin/person/${p.id}/photo`;
    if (cloudEnabled) api(photoPath).then(data=>{photo.src=data.photo;}).catch(error=>{
      if (personDialog.open) alert(error.message,true);
    });
    else photo.src=photoPath;
    photo.alt='Foto pendaftaran';
    const form=el('form',null,'form-grid');
    const name=input('name',p.name), division=el('select'), bank=input('bank',p.bank ?? '');
    name.required=true;
    name.maxLength=100;
    division.name='division';
    for (const option of state.divisions) division.add(new Option(option,option,false,option===p.division));
    bank.inputMode='numeric';
    bank.maxLength=40;
    const note=el('textarea');
    note.name='note';
    note.value=p.note ?? '';
    note.maxLength=300;
    const reviewed=input('reviewed','','checkbox');
    const reviewLabel=field(' Saya sudah memeriksa data yang mirip',reviewed);
    reviewLabel.prepend(reviewed);
    reviewLabel.className='wide check-label';
    const actions=el('div',null,'wide action-row');
    if (p.status!=='active') actions.append(submit('Setujui dan buat QR','approve'));
    actions.append(submit('Simpan isian','save'));
    if (['pending','returned'].includes(p.status)) actions.append(submit('Kembalikan','return'));
    const feedback=el('p',null,'wide status');
    feedback.setAttribute('role','status');
    form.append(field('Nama lengkap',name),field('Divisi',division),field('Nomor rekening',bank),
      field('Catatan verifikasi',note),reviewLabel,actions,feedback);
    if (p.status==='active') {
      actions.append(button('Ganti QR dan PIN',async event=>{
        if (!confirm('QR dan PIN lama akan berhenti berlaku. Buat pengganti sekarang?')) return;
        event.currentTarget.disabled=true;
        try {
          const answer=await api(`/api/admin/person/${p.id}/rotate`,{});
          personDialog.close();
          await showTag(p.id,answer.pin);
        } catch(error) { alert(error.message,true); if(personDialog.open) feedback.textContent=error.message; }
        finally { const b=actions.querySelector('button:disabled'); if(b) b.disabled=false; }
      },'outline'));
      actions.append(button('Nonaktifkan',async event=>{
        if (!confirm('Karyawan tidak dapat absen dengan QR ini setelah dinonaktifkan. Lanjutkan?')) return;
        const b=event.currentTarget;
        b.disabled=true;
        try { await api(`/api/admin/person/${p.id}/deactivate`,{}); personDialog.close(); await load(); }
        catch(error) { if(personDialog.open) feedback.textContent=error.message; else noticeError(error); }
        finally { b.disabled=false; }
      },'outline'));
    }
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const b=event.submitter;
      const mode=b.value;
      for (const action of actions.querySelectorAll('button')) action.disabled=true;
      feedback.textContent='Menyimpan…';
      try {
        const response=await api(`/api/admin/person/${p.id}/edit`,{name:name.value,division:division.value,
          bank:bank.value,note:note.value,reviewed:reviewed.checked,mode});
        personDialog.close();
        if (mode==='approve') {
          $('people-filter').value='active';
          await showTag(p.id,response.pin);
        }
        await load();
        alert(mode==='approve'?'Karyawan aktif. Name tag siap dicetak.':'Data karyawan tersimpan.');
      } catch(error) {
        feedback.textContent=error.message;
        feedback.classList.add('error');
        if (!personDialog.open || error.status===401) noticeError(error);
      } finally { for (const action of actions.querySelectorAll('button')) action.disabled=false; }
    });
    host.append(head,photo,form);
    personDialog.showModal();
  }

  async function showTag(id,pinCode) {
    const path=`/api/admin/person/${id}`;
    const [r,photoData]=await Promise.all([api(path+'/nametag'),cloudEnabled?api(path+'/photo'):null]);
    const host=$('tag-content');
    const tag=el('article',null,'nametag');
    const mark=el('div',null,'tag-info');
    mark.append(el('h2',r.name),el('p',r.division),el('strong',r.code));
    const identity=el('div',null,'tag-identity');
    const portrait=el('img',null,'tag-photo');
    portrait.src=photoData?.photo ?? path+'/photo';
    portrait.alt='Foto '+r.name;
    identity.append(portrait,mark);
    const img=el('img',null,'tag-qr');
    img.src=r.qr;
    img.alt='QR name tag ' + r.code;
    tag.append(el('p','PT VIGU FARM INDONESIA','eyebrow tag-company'),identity,img);
    const title=el('div',null,'section-head print-hide');
    title.append(el('h2','Name tag'),close(tagDialog));
    host.replaceChildren(title,tag);
    if (pinCode) {
      const line=el('div',null,'pin-slip print-hide');
      line.append(el('span','PIN awal Cek Absen'),el('strong',pinCode),el('p','Sampaikan PIN secara pribadi. PIN tidak ikut tercetak.'));
      host.append(line);
    }
    const controls=el('div',null,'action-row print-hide');
    const print=button('Cetak name tag',()=>window.print());
    print.disabled=true;
    const printStatus=el('p',null,'status print-hide');
    printStatus.setAttribute('role','status');
    controls.append(print);
    host.append(controls,printStatus);
    tagDialog.showModal();
    try { await Promise.all([img.decode(),portrait.decode()]); print.disabled=false; }
    catch { printStatus.textContent='Foto atau QR belum bisa dimuat. Buka kembali name tag.'; printStatus.classList.add('error'); }
  }
  for (const [dialog,content] of [[personDialog,'person-content'],[tagDialog,'tag-content'],[correctionDialog,'correction-content']])
    dialog.addEventListener('close',()=>$(content).replaceChildren());

  function drawOffice() {
    if (!map) return;
    const {lat,lng,radius}=officeValues();
    if (![lat,lng,radius].every(Number.isFinite)||Math.abs(lat)>90||Math.abs(lng)>180||radius<10||radius>2000) return;
    if (!circle) {
      circle=L.circle([lat,lng],{radius,color:'#186545',fillColor:'#36a674',fillOpacity:0.25}).addTo(map);
      pin=L.circleMarker([lat,lng],{radius:6,color:'#fff',weight:2,fillColor:'#186545',fillOpacity:1}).addTo(map);
    } else {
      circle.setLatLng([lat,lng]).setRadius(radius);
      pin.setLatLng([lat,lng]);
    }
  }
  function officeValues() {
    return {lat:officeLat.valueAsNumber,lng:officeLng.valueAsNumber,radius:officeRadius.valueAsNumber};
  }
  function setCenter(lat,lng) {
    officeLat.value=lat.toFixed(7);
    officeLng.value=lng.toFixed(7);
    drawOffice();
  }
  function setOfficeFields({lat,lng,radius}) {
    officeRadius.value=radiusSlider.value=radius;
    setCenter(lat,lng);
  }
  function showMap() {
    if (!map) {
      if (!window.L) return alert('Peta belum dapat dimuat.',true);
      const office=state.office;
      // Tampilan awal mengikuti area umum Marking Kebun. Area absen tetap kosong hingga admin menyimpan.
      map=L.map('office-map').setView(office?[office.lat,office.lng]:[-7.12,109.05],office?18:13);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{
        maxZoom:19,attribution:'© OpenStreetMap contributors'
      }).addTo(map);
      map.on('click',event=>{
        if (officeBusy) return;
        setCenter(event.latlng.lat,event.latlng.lng);
        status('office-status','Pusat baru belum disimpan.');
      });
      drawOffice();
    }
    requestAnimationFrame(()=>map.invalidateSize());
  }
  officeForm.addEventListener('input',event=>{
    if (event.target===radiusSlider) officeRadius.value=radiusSlider.value;
    if (event.target===officeRadius && officeRadius.validity.valid) radiusSlider.value=officeRadius.value;
    drawOffice();
    status('office-status','Perubahan belum disimpan.');
  });
  function lockOffice(busy) {
    officeBusy=busy;
    for (const field of [officeGps,officeSave,officeLat,officeLng,officeRadius,radiusSlider]) field.disabled=busy;
  }
  async function saveOffice(fromGps=false) {
    const result=await api('/api/admin/office',officeValues());
    state.office=result.office;
    setOfficeFields(state.office);
    if (circle && !map.getBounds().contains(circle.getBounds())) {
      map.fitBounds(circle.getBounds(),{maxZoom:18,padding:[24,24]});
    }
    status('office-status',`${fromGps?'Pusat GPS':'Area absensi'} tersimpan. Radius ${state.office.radius} m.`);
  }
  officeGps.addEventListener('click',async ()=>{
    if (officeBusy || !officeRadius.reportValidity()) return;
    lockOffice(true);
    status('office-status','');
    status('gps-label','Mencari posisi perangkat…');
    try {
      const p=await positionOnce();
      const coords=[p.lat,p.lng];
      if (map) {
        map.setView(coords,18);
        if (!locationDot) {
          locationDot=L.circleMarker(coords,{radius:6,color:'#fff',fillOpacity:1,fillColor:'#2276de'}).addTo(map);
          accuracyCircle=L.circle(coords,{radius:p.accuracy,color:'#2276de',fillOpacity:0.13}).addTo(map);
        } else {
          locationDot.setLatLng(coords);
          accuracyCircle.setLatLng(coords).setRadius(p.accuracy);
        }
      }
      setCenter(p.lat,p.lng);
      status('gps-label',`Akurasi GPS ±${Math.round(p.accuracy)} m.`);
      status('office-status','Menyimpan pusat GPS…');
      await saveOffice(true);
    } catch(error) {
      if (error.status===401) noticeError(error);
      status('gps-label','');
      status('office-status',`Area belum tersimpan. ${error.message}`,true);
    } finally { lockOffice(false); }
  });
  officeForm.addEventListener('submit',async event=>{
    event.preventDefault();
    if (officeBusy) return;
    lockOffice(true);
    status('office-status','Menyimpan area…');
    try { await saveOffice(); }
    catch(error) {
      if(error.status===401) noticeError(error);
      status('office-status',error.message,true);
    } finally { lockOffice(false); }
  });

  async function loadReport() {
    const from=reportForm.elements.from.value,to=reportForm.elements.to.value;
    if (!from||!to) return;
    const version=++reportVersion;
    alert('Memuat rekap…');
    try {
      const report=await api('/api/admin/report?'+new URLSearchParams({from,to}));
      if (version!==reportVersion) return;
      rows=report.rows;
      previewRange={from,to};
      $('export-csv').hidden=false;
      $('export-summary').hidden=false;
      $('report-range').textContent=`Periode ${formatDay(from)} – ${formatDay(to)}`;
      drawReport();
      alert('');
    } catch(error) { if (version===reportVersion) noticeError(error); }
  }
  reportForm.addEventListener('submit',event=>{event.preventDefault();loadReport();});
  monthSelect.addEventListener('change',()=>{
    if (monthSelect.value) { setReportMonth(); loadReport(); }
  });
  for (const key of ['from','to']) reportForm.elements[key].addEventListener('change',()=>{monthSelect.value='';});
  reportFilter.addEventListener('change',drawReport);
  divisionFilter.addEventListener('change',drawReport);
  const reportRows=()=>rows.filter(r=>(!divisionFilter.value||r.division===divisionFilter.value) &&
    (!reportFilter.value||r.complete===(reportFilter.value==='closed')));
  const summaryColumns=['Kode','Nama','Divisi','Hari tercatat masuk','Hari lengkap','Belum lengkap'];
  function summarize(records) {
    const people=new Map();
    for (const {code,name,division,complete} of records) {
      if (!people.has(code)) people.set(code,{code,name,division,entered:0,complete:0});
      const person=people.get(code);
      person.entered++;
      if (complete) person.complete++;
    }
    return [...people.values()].sort((a,b)=>a.name.localeCompare(b.name,'id')||a.code.localeCompare(b.code))
      .map(p=>[p.code,p.name,p.division,p.entered,p.complete,p.entered-p.complete]);
  }
  $('export-csv').addEventListener('click',()=>{
    if (!previewRange) return;
    downloadCsv(`absensi-rincian-${previewRange.from}-${previewRange.to}.csv`,[
      ['Kode','Nama','Divisi',...attendanceColumns],
      ...reportRows().map(r=>[r.code,r.name,r.division,...attendanceCells(r)])
    ]);
  });
  $('export-summary').addEventListener('click',()=>{
    if (!previewRange) return;
    downloadCsv(`absensi-ringkasan-${previewRange.from}-${previewRange.to}.csv`,[
      summaryColumns,...summarize(reportRows())
    ]);
  });
  function reportTable(columns) {
    const table=el('table'), thead=el('thead'), headings=el('tr'), tbody=el('tbody');
    headings.append(...columns.map(title=>el('th',title)));
    thead.append(headings);
    table.append(thead,tbody);
    return {table,tbody};
  }
  function drawReport() {
    if (!previewRange) return;
    const filtered=reportRows();
    metrics($('report-metrics'),[
      [filtered.filter(r=>r.complete).length,'Hari hadir lengkap'],
      [filtered.filter(r=>!r.complete).length,'Belum lengkap']
    ]);
    const dest=$('report-table'), summary=$('report-summary');
    dest.replaceChildren();
    summary.replaceChildren();
    if (!filtered.length) return dest.append(el('p','Belum ada absensi pada pilihan ini.','muted'));
    const totals=reportTable(summaryColumns);
    for (const record of summarize(filtered)) {
      const row=el('tr');
      row.append(...record.map(value=>el('td',value)));
      totals.tbody.append(row);
    }
    summary.append(el('h3','Ringkasan per karyawan'),totals.table);
    const {table,tbody}=reportTable(['Tanggal','Karyawan','Divisi',...attendanceColumns.slice(1),'Tindakan']);
    for (const r of filtered) {
      const tr=el('tr');
      for (const value of [formatDay(r.day),`${r.name} · ${r.code}`,r.division,clock(r.inAt),clock(r.outAt),
        r.complete?(r.corrected?'Lengkap · koreksi':'Lengkap'):'Belum lengkap']) tr.append(el('td',value));
      const action=el('td');
      if (!r.complete) action.append(button('Periksa',()=>editCorrection(r),'outline'));
      tr.append(action);
      tbody.append(tr);
    }
    dest.append(el('h3','Rincian masuk dan keluar'),table);
  }
  function editCorrection(r) {
    const host=$('correction-content');
    const head=el('div',null,'section-head');
    head.append(el('h2','Catat jam keluar'),close(correctionDialog));
    const form=el('form',null,'stack'), time=input('time','','time'), reason=el('textarea'), message=el('p',null,'status');
    time.required=true;
    reason.required=true;
    reason.maxLength=300;
    message.setAttribute('role','status');
    form.append(field('Jam keluar WIB',time),field('Alasan koreksi',reason),submit('Simpan koreksi','save'),message);
    host.replaceChildren(head,el('p',`${r.name} · ${formatDay(r.day)} · Masuk ${clock(r.inAt)} WIB`),form);
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const b=event.submitter;
      b.disabled=true;
      try {
        await api('/api/admin/correction',{id:r.id,day:r.day,time:time.value,reason:reason.value});
        correctionDialog.close();
        await loadReport();
        alert('Jam keluar dan alasan koreksi tersimpan.');
      } catch(error) { message.textContent=error.message; message.classList.add('error'); }
      finally { b.disabled=false; }
    });
    correctionDialog.showModal();
  }
  try { await load(); }
  catch(error) { if (error.status!==401) status('login-status',error.message,true); }
}
