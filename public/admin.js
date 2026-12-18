import { $,api,button,clock,el,formatDay,matrixView,positionOnce,reportTable,status } from './app.js';
import { cloudEnabled, supabaseEnabled, workerEnabled } from './cloud.js';
import { activityLines, attendanceColumns, attendanceStatus, checkoutLabel, downloadAttendance, durationLabel, formatWorkdays, summarizeAttendance,
  summaryCells, summaryColumns, totalMinutes, totalWorkdays, workMinutes } from './report-export.js';
import { monthRange, periodSelection, setPeriodFields } from './period-controls.js';
import { adjacentDay, duplicatePersonWarning } from './period-rules.js';

const labels={pending:'Menunggu verifikasi',active:'Aktif',returned:'Dikembalikan',inactive:'Arsip'};
const close = dialog => button('Tutup',() => dialog.close(),'outline');
const cardColumns=4, cardRows=2;
const cardsPerSheet=cardColumns*cardRows;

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
  const faceDialog=$('face-dialog');
  const registerDialog=$('register-dialog'), register=$('register'), preview=$('photo-preview');
  const closeRegister=$('close-register');
  const photoInputs=[register.elements.cameraPhoto,register.elements.photo];
  let selectedPhoto=null, compressedPhoto=null;
  const alert = (message,error=false)=>status('admin-status',message,error);
  const reportFilter=$('report-status-filter'), divisionFilter=$('report-division');
  const reportPerson=$('report-person'), exportExcel=$('export-excel'), exportPdf=$('export-pdf');

  const needsPhoto=()=>!state?.dailyRegistration || register.elements.type.value==='monthly';
  function showPhotoInputs() {
    for (const input of photoInputs) input.closest('label').hidden=!needsPhoto();
    preview.hidden=!needsPhoto() || !preview.hasAttribute('src');
  }
  register.elements.type.addEventListener('change',showPhotoInputs);

  async function load() {
    state=await api('/api/admin/state');
    $('admin-dashboard').hidden=false;
    $('login-panel').hidden=true;
    $('logout').hidden=false;
    $('employee-type').hidden=!state.dailyRegistration;
    showPhotoInputs();
    const method=$('attendance-method');
    method.hidden=!workerEnabled;
    if (!state.face?.ready) {
      method.textContent=state.face?.required?'Pemroses wajah belum siap. Hubungi admin.':
        'Absensi menggunakan QR. Pemroses wajah belum terhubung.';
    } else if (state.face.preferred) {
      method.textContent='Scan wajah utama. QR tersedia sebagai cadangan.';
    } else {
      method.textContent=state.face.required?'Absensi menggunakan scan wajah.':'Absensi menggunakan QR. Pendaftaran wajah tersedia.';
    }
    if (!reportForm.elements.month.options.length) {
      setPeriodFields(reportForm,state.today);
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
      for (const dialog of [registerDialog,personDialog,tagDialog,correctionDialog,faceDialog]) if(dialog.open) dialog.close();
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
  const printPeople=$('print-people');
  printPeople.addEventListener('click',()=>showTagPicker());
  const compareName=value=>value.trim().toLowerCase();
  const compareBank=value=>(value??'').replace(/[ -]/g,'');
  register.elements.name.addEventListener('input',()=>{
    const name=compareName(register.elements.name.value);
    const same=name && state?.people.some(p=>compareName(p.name)===name);
    status('register-duplicate',same?'Nama lengkap sudah tercatat. Periksa saat verifikasi.':'');
  });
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
      preview.hidden=!needsPhoto();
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
      const withPhoto=needsPhoto();
      if (withPhoto && !selectedPhoto) throw Error('Ambil atau pilih foto untuk kartu.');
      const result=await api('/api/admin/register',{name:name.value,division:division.value,
        type:withPhoto?'monthly':'daily',photo:withPhoto?await compressedPhoto:undefined});
      register.reset();
      selectedPhoto=compressedPhoto=null;
      preview.hidden=true;
      preview.removeAttribute('src');
      showPhotoInputs();
      status('register-status','');
      status('register-duplicate','');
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
    const activeCount=state.people.filter(p=>p.status==='active').length;
    printPeople.hidden=Boolean(state.face?.required);
    printPeople.disabled=activeCount===0;
    metrics($('people-count'),[
      [state.people.filter(p=>p.status==='pending').length,'Menunggu verifikasi'],
      [activeCount,'Aktif']
    ]);
    const list=$('people-list');
    list.replaceChildren();
    const filter=$('people-filter').value, query=search.value.trim().toLowerCase();
    const selected=state.people.filter(p=>(filter==='all'?p.status!=='inactive':p.status===filter) &&
      `${p.name} ${p.code} ${p.division}`.toLowerCase().includes(query));
    if (!selected.length) list.append(el('p','Belum ada karyawan pada daftar ini.','muted'));
    for (const p of selected) {
      const row=el('article',null,'person-row');
      const info=el('div');
      info.append(el('h3',p.name),el('p',`${p.code} · ${p.division}`,'muted'));
      if (p.has_photo!==undefined) info.append(el('p',p.has_photo?'Pakai foto':'Tanpa foto','muted'));
      const actions=el('div',null,'action-row');
      const badge=el('span',labels[p.status],`badge ${p.status}`);
      actions.append(badge,button(p.status==='pending'?'Periksa':'Buka data',()=>editPerson(p),'outline'));
      if (p.status==='active' && !state.face?.required) actions.append(button('Kartu ID',()=>showTag(p.id).catch(noticeError)));
      if (p.status==='active' && p.has_photo!==0 && state.face?.ready) actions.append(
        button(p.face_registered?'Kelola wajah':'Daftarkan wajah',()=>showFaceEnrollment(p),'outline'));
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
    photo.hidden=p.has_photo===0 || cloudEnabled;
    if (p.has_photo!==0 && cloudEnabled) api(photoPath).then(data=>{
      if (data.photo) { photo.src=data.photo; photo.hidden=false; }
    }).catch(error=>{
      if (personDialog.open) alert(error.message,true);
    });
    else if (p.has_photo!==0) photo.src=photoPath;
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
    const reviewLabel=field('Saya sudah memeriksa kecocokan data ini',reviewed);
    reviewLabel.prepend(reviewed);
    reviewLabel.className='wide check-label';
    const actions=el('div',null,'wide action-row');
    if (p.status!=='active') actions.append(submit(state.face?.required?'Aktifkan karyawan':
      p.status==='inactive'?'Aktifkan dan buat QR':'Setujui dan buat QR','approve'));
    actions.append(submit('Simpan isian','save'));
    if (['pending','returned'].includes(p.status)) actions.append(submit('Kembalikan','return'));
    const feedback=el('p',null,'wide status');
    feedback.setAttribute('role','status');
    const duplicateStatus=el('p',null,'wide status warning');
    duplicateStatus.setAttribute('role','status');
    function showDuplicates() {
      reviewed.checked=false;
      const others=state.people.filter(record=>record.id!==p.id);
      const nameValue=compareName(name.value), bankValue=compareBank(bank.value);
      const warning=duplicatePersonWarning({sameName:nameValue && others.some(record=>compareName(record.name)===nameValue),
        sameBank:bankValue && others.some(record=>compareBank(record.bank)===bankValue)});
      duplicateStatus.textContent=warning??'';
      reviewLabel.hidden=!warning;
      feedback.textContent='';
    }
    name.addEventListener('input',showDuplicates);
    bank.addEventListener('input',showDuplicates);
    showDuplicates();
    form.append(field('Nama lengkap',name),field('Divisi',division),field('Nomor rekening',bank));
    form.append(field('Catatan verifikasi',note),duplicateStatus,reviewLabel,feedback,actions);
    if (p.status==='active' && !state.face?.required) {
      actions.append(button('Ganti QR',async event=>{
        if (!confirm('QR lama akan berhenti berlaku. Buat pengganti sekarang?')) return;
        event.currentTarget.disabled=true;
        try {
          await api(`/api/admin/person/${p.id}/rotate`,{});
          personDialog.close();
          await showTag(p.id,true);
        } catch(error) { alert(error.message,true); if(personDialog.open) feedback.textContent=error.message; }
        finally { const b=actions.querySelector('button:disabled'); if(b) b.disabled=false; }
      },'outline'));
    }
    if (p.status!=='inactive') {
      actions.append(button('Hapus karyawan',async ()=>{
        if (!confirm(`Arsipkan ${p.name}? Riwayat absensi tetap tersimpan.`)) return;
        for (const action of actions.querySelectorAll('button')) action.disabled=true;
        try {
          await api(`/api/admin/person/${p.id}/deactivate`,{});
          personDialog.close();
          await load();
          alert('Karyawan dipindahkan ke Arsip karyawan.');
        }
        catch(error) { if(personDialog.open) feedback.textContent=error.message; else noticeError(error); }
        finally { for (const action of actions.querySelectorAll('button')) action.disabled=false; }
      },'outline'));
    }
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const mode=event.submitter?.value||'save';
      if (mode!=='return' && !reviewLabel.hidden && !reviewed.checked) {
        reviewed.focus();
        feedback.textContent='Centang konfirmasi setelah mengecek data yang sama.';
        feedback.classList.add('error');
        return;
      }
      for (const action of actions.querySelectorAll('button')) action.disabled=true;
      feedback.textContent='Menyimpan…';
      feedback.classList.remove('error');
      try {
        await api(`/api/admin/person/${p.id}/edit`,{name:name.value,division:division.value,
          bank:bank.value,note:note.value,reviewed:reviewed.checked,mode});
        personDialog.close();
        if (mode==='approve') {
          $('people-filter').value='active';
          if (!state.face?.required) await showTag(p.id,true);
        }
        await load();
        alert(mode==='approve'?(state.face?.required?'Karyawan aktif. Daftarkan wajah dari daftar karyawan.':
          'Karyawan aktif. Kartu ID siap dicetak.'):'Data karyawan tersimpan.');
      } catch(error) {
        feedback.textContent=error.message;
        feedback.classList.add('error');
        if (error.status===409 && /Nama lengkap sama|Nomor rekening sama/.test(error.message)) reviewLabel.hidden=false;
        if (!personDialog.open || error.status===401) noticeError(error);
      } finally { for (const action of actions.querySelectorAll('button')) action.disabled=false; }
    });
    host.append(head,photo,form);
    personDialog.showModal();
  }

  function showFaceEnrollment(person) {
    const path=`/api/admin/person/${person.id}`;
    const host=$('face-content'), head=el('div',null,'section-head');
    head.append(el('h2','Registrasi wajah'),close(faceDialog));
    const camera=el('div',null,'face-capture'), info=el('p',null,'status');
    camera.hidden=true;
    info.setAttribute('role','status');
    const controller=new AbortController();
    faceDialog.addEventListener('close',()=>{controller.abort();host.replaceChildren();},{once:true});
    const begin=button(person.face_registered?'Daftarkan ulang':'Mulai scan',async()=>{
      begin.disabled=true;
      if (remove) remove.disabled=true;
      try {
        info.textContent='Menyiapkan kamera…';
        const {queuedCapture}=await import('./face-scan.js');
        controller.signal.throwIfAborted();
        await queuedCapture({
          host:camera,signal:controller.signal,
          join:()=>api(path+'/face-start',{}),
          poll:proof=>api(path+'/face-queue',{proof}),
          cancel:proof=>api(path+'/face-cancel',{proof}),
          finish:(proof,frames)=>api(path+'/face-enroll',{proof,frames}),
          status:message=>{if (!controller.signal.aborted) info.textContent=message;}
        });
        if (faceDialog.open) faceDialog.close();
        await load();
        alert('Wajah terdaftar untuk '+person.name+'.');
      } catch(error) {
        if (!controller.signal.aborted) info.textContent=error.message;
      } finally { begin.disabled=false;if (remove) remove.disabled=false; }
    });
    const remove=person.face_registered?button('Hapus data wajah',async()=>{
      if (!confirm(`Hapus data pengenal wajah untuk ${person.name}?`)) return;
      remove.disabled=true;
      begin.disabled=true;
      try {
        await api(path+'/face-remove',{});
        if (faceDialog.open) faceDialog.close();
        await load();
        alert('Data wajah dihapus.');
      } catch(error) { info.textContent=error.message; }
      finally { remove.disabled=false; begin.disabled=false; }
    },'outline'):null;
    const buttons=el('div',null,'action-row');
    buttons.append(begin);
    if (remove) buttons.append(remove);
    host.replaceChildren(head,el('p',`${person.name} · ${person.code}`),
      el('p','Minta karyawan yang tertera mengikuti instruksi kamera. Data pengenal wajah disimpan pada komputer pemroses.'),
      buttons,info,camera);
    faceDialog.showModal();
  }

  function showTagPicker(selection=new Set()) {
    const people=state.people.filter(person=>person.status==='active')
      .sort((a,b)=>a.name.localeCompare(b.name,'id')||a.id-b.id);
    const host=$('tag-content'), title=el('div',null,'section-head');
    title.append(el('h2','Pilih kartu karyawan'),close(tagDialog));
    const query=input('card-search','','search'), list=el('div',null,'tag-picker-list');
    const count=el('p',null,'status'), actions=el('div',null,'action-row');
    count.setAttribute('role','status');
    const previewButton=button('Pratinjau cetak',()=>{
      const ids=people.filter(person=>selection.has(person.id)).map(person=>person.id);
      return showTags(ids,{selection});
    });
    const selectAll=button('Pilih semua hasil',()=>{
      for (const person of results()) selection.add(person.id);
      draw();
    },'outline');
    const clear=button('Kosongkan pilihan',()=>{selection.clear();draw();},'outline');

    function results() {
      const term=query.value.trim().toLowerCase();
      return people.filter(p=>`${p.name} ${p.code} ${p.division}`.toLowerCase().includes(term));
    }
    function updateCount() {
      count.textContent=`${people.filter(p=>selection.has(p.id)).length} kartu dipilih`;
      previewButton.disabled=!people.some(p=>selection.has(p.id));
      clear.disabled=selection.size===0;
    }
    function draw() {
      list.replaceChildren();
      const visible=results();
      selectAll.disabled=visible.length===0;
      for (const person of visible) {
        const box=input('employee-card',String(person.id),'checkbox');
        box.checked=selection.has(person.id);
        box.addEventListener('change',()=>{
          if (box.checked) selection.add(person.id);
          else selection.delete(person.id);
          updateCount();
        });
        const label=el('label',null,'tag-choice check-label');
        const text=el('span');
        text.append(el('strong',person.name),el('small',`${person.code} · ${person.division}`,'muted'));
        label.append(box,text);
        list.append(label);
      }
      if (!visible.length) list.append(el('p','Karyawan aktif tidak ditemukan.','muted'));
      updateCount();
    }
    query.addEventListener('input',draw);
    actions.append(previewButton,selectAll,clear);
    host.replaceChildren(title,field('Cari nama, NIK, atau divisi',query),list,count,actions);
    if (!tagDialog.open) tagDialog.showModal();
    draw();
    query.focus();
  }

  async function loadTag(id) {
    const path=`/api/admin/person/${id}`;
    const r=await api(path+'/nametag');
    const hasPossiblePhoto=r.has_photo!==0;
    const photoSource=hasPossiblePhoto?(cloudEnabled?(await api(path+'/photo')).photo:path+'/photo'):'';
    const tag=el('article',null,photoSource?'nametag tag-monthly':'nametag tag-daily');
    tag.setAttribute('aria-label',`Kartu ${r.name}`);
    const brand=el('header',null,'tag-brand'), logo=el('img',null,'tag-logo');
    logo.src=$('brand-logo').src;
    logo.alt='';
    brand.append(logo,el('strong','VIGU FARM'));
    const mark=el('div',null,'tag-info'), img=el('img',null,'tag-qr');
    const heading=el('h3',r.name,r.name.length>54?'tag-name-long':r.name.length>29?'tag-name-medium':undefined);
    const code=el('footer',null,'tag-code');
    const qrFrame=el('div',null,'tag-qr-frame');
    code.append(el('span','No. Karyawan'),el('strong',r.code));
    mark.append(heading,el('p',r.division));
    img.src=r.qr;
    img.alt='QR absensi '+r.code;
    qrFrame.append(img);
    tag.append(brand,mark);
    const ready=[logo.decode(),img.decode()];
    if (photoSource) {
      const media=el('div',null,'tag-media');
      const portrait=el('img',null,'tag-photo');
      portrait.alt='Foto '+r.name;
      portrait.src=photoSource;
      media.append(portrait,qrFrame);
      tag.append(media);
      ready.push(portrait.decode());
    } else {
      tag.append(qrFrame);
    }
    tag.append(code);
    await Promise.all(ready);
    return tag;
  }

  function drawTagSheets(preview,cards) {
    const pages=document.createDocumentFragment();
    let pageNumber=0;
    for (let i=0;i<cards.length;i+=cardsPerSheet) {
      const page=el('section',null,'tag-page'), sheet=el('div',null,'tag-sheet');
      page.append(el('p',`Halaman ${++pageNumber}`,'tag-side-label print-hide'),sheet);
      sheet.style.setProperty('--card-columns',cardColumns);
      sheet.style.setProperty('--card-rows',cardRows);
      sheet.append(...cards.slice(i,i+cardsPerSheet));
      for (const [direction, count] of [['vertical',cardColumns],['horizontal',cardRows]]) {
        for (let index=0;index<=count;index++) {
          const line=el('span',null,`tag-cut-guide tag-cut-${direction}`);
          line.setAttribute('aria-hidden','true');
          line.style.setProperty('--cut-index',index);
          sheet.append(line);
        }
      }
      pages.append(page);
    }
    preview.replaceChildren(pages);
    return pageNumber;
  }

  const showTag=(id,issued=false)=>showTags([id],{issued});
  async function showTags(ids,{issued=false,selection}={}) {
    const host=$('tag-content');
    const title=el('div',null,'section-head print-hide');
    title.append(el('h2','Pratinjau kartu ID'),close(tagDialog));
    host.replaceChildren(title);
    const preview=el('div',null,'tag-preview');
    const controls=el('div',null,'action-row print-hide');
    const print=button('Cetak / Simpan PDF',()=>window.print());
    print.disabled=true;
    const printStatus=el('p',null,'status print-hide');
    printStatus.setAttribute('role','status');
    const retry=button('Muat ulang kartu',()=>showTags(ids,{issued,selection}),'outline');
    retry.hidden=true;
    controls.append(print,retry);
    if (selection) controls.append(button('Kembali ke pilihan',()=>showTagPicker(selection),'outline'));
    host.append(printStatus,controls,preview);
    if (!tagDialog.open) tagDialog.showModal();
    try {
      const cards=[];
      for (let i=0;i<ids.length;i+=4) {
        printStatus.textContent=`Memuat kartu. ${cards.length} dari ${ids.length} siap…`;
        cards.push(...await Promise.all(ids.slice(i,i+4).map(loadTag)));
        if (!preview.isConnected) return;
      }
      const pages=drawTagSheets(preview,cards);
      printStatus.textContent=`${cards.length} kartu · ${pages} halaman A4 lanskap. Kisi potong 6 × 9 cm. Cetak dengan skala 100%.`;
      print.disabled=false;
    } catch(error) {
      if (!preview.isConnected) return;
      if (error.status===401) return noticeError(error);
      printStatus.textContent=`${issued?'QR sudah diterbitkan. ':''}Kartu belum bisa dimuat. ${error.message}`;
      printStatus.classList.add('error');
      retry.hidden=false;
    }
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
    const {month,part}=periodSelection(reportForm);
    const range=part==='custom'
      ? {from:reportForm.elements.from.value,to:reportForm.elements.to.value}
      : monthRange(month,part);
    if (!range?.from || !range?.to || range.from>range.to) return alert('Pilih bulan, tahun, dan rentang tanggal yang valid.',true);
    const {from,to}=range;
    const version=++reportVersion;
    alert('Memuat rekap…');
    try {
      const report=await api('/api/admin/report?'+new URLSearchParams({from,to}));
      if (version!==reportVersion) return;
      rows=report.rows;
      previewRange={from,to,today:report.today??state.today};
      exportExcel.hidden=exportPdf.hidden=false;
      $('report-range').textContent=`Periode ${formatDay(from)} – ${formatDay(to)}`;
      drawReport();
      alert('');
    } catch(error) { if (version===reportVersion) noticeError(error); }
  }
  reportForm.addEventListener('submit',event=>{event.preventDefault();loadReport();});
  reportForm.elements.part.addEventListener('change',()=>{
    const {from,to,month,year,part}=reportForm.elements;
    const custom=part.value==='custom';
    $('report-custom').hidden=from.disabled=to.disabled=!custom;
    month.disabled=year.disabled=custom;
    const defaults=previewRange ?? monthRange(state.today.slice(0,7),'full');
    if (custom && !from.value) { from.value=defaults.from; to.value=defaults.to; }
  });
  reportForm.addEventListener('change',()=>{
    reportVersion++;
    exportExcel.hidden=exportPdf.hidden=true;
    alert('Klik Tampilkan untuk memuat periode yang dipilih.');
  });
  reportFilter.addEventListener('change',drawReport);
  divisionFilter.addEventListener('change',drawReport);
  reportPerson.addEventListener('input',drawReport);
  function matchesReportPerson(person) {
    const query=reportPerson.value.trim().toLowerCase();
    return (!divisionFilter.value||person.division===divisionFilter.value) &&
      (!query||(person.name+' '+person.code).toLowerCase().includes(query));
  }
  function reportData() {
    const onlyRecords=Boolean(reportFilter.value);
    return {...previewRange,onlyRecords,
      rows:rows.filter(r=>matchesReportPerson(r) && (!onlyRecords||r.complete===(reportFilter.value==='closed'))),
      roster:state.people.filter(matchesReportPerson).map(({code,name,division,status,registered_at})=>
        ({code,name,division,status,registeredAt:registered_at}))};
  }
  for (const [control,format] of [[exportExcel,'xlsx'],[exportPdf,'pdf']]) {
    control.addEventListener('click',async ()=>{
      if (!previewRange || control.hidden) return;
      control.disabled=true;
      try {
        const filterText=[divisionFilter.selectedOptions[0].text,reportFilter.selectedOptions[0].text,
          reportPerson.value.trim() && 'Cari '+reportPerson.value.trim()].filter(Boolean).join(' | ');
        await downloadAttendance(format,{...reportData(),filterText});
      } catch(error) { alert(error.message,true); }
      finally { control.disabled=false; }
    });
  }
  function drawReport() {
    if (!previewRange) return;
    const report=reportData(), filtered=report.rows;
    metrics($('report-metrics'),[
      [filtered.filter(r=>r.complete).length,'Hari hadir lengkap'],
      [filtered.filter(r=>!r.complete).length,'Belum lengkap'],
      [durationLabel(totalMinutes(filtered)),'Total jam kerja'],
      [formatWorkdays(totalWorkdays(filtered)),'Hari kerja']
    ]);
    const dest=$('report-table'), summary=$('report-summary');
    dest.replaceChildren();
    summary.replaceChildren();
    $('report-matrix').replaceChildren(matrixView(report));
    if (!filtered.length) return dest.append(el('p','Belum ada absensi pada pilihan ini.','muted'));
    const totals=reportTable([...summaryColumns,'Tanggal masuk']);
    for (const record of summarizeAttendance(filtered)) {
      const row=el('tr');
      row.append(...summaryCells(record).map(value=>el('td',value)),
        el('td',record.days.slice().sort().map(formatDay).join(', '),'report-days'));
      totals.tbody.append(row);
    }
    summary.append(el('h3','Ringkasan per karyawan'),totals.table);
    const {table,tbody}=reportTable(['Tanggal','Karyawan','Divisi',...attendanceColumns.slice(1),'Aktivitas','Tindakan']);
    for (const r of filtered) {
      const tr=el('tr');
      for (const value of [formatDay(r.day),`${r.name} · ${r.code}`,r.division,clock(r.inAt),checkoutLabel(r)||'—',
        durationLabel(workMinutes(r))||'—',attendanceStatus(r)]) tr.append(el('td',value));
      const activity=el('td',null,'report-activity');
      for (const line of activityLines(r)) activity.append(el('span',line.text,line.warning?'activity-warning':undefined));
      tr.append(activity);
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
    const outDay=input('out-day',r.day,'date');
    outDay.min=r.day;
    outDay.max=adjacentDay(r.day,1);
    outDay.required=true;
    time.required=true;
    reason.required=true;
    reason.maxLength=300;
    message.setAttribute('role','status');
    form.append(field('Tanggal keluar',outDay),field('Jam keluar WIB',time),field('Alasan koreksi',reason),submit('Simpan koreksi','save'),message);
    host.replaceChildren(head,el('p',`${r.name} · ${formatDay(r.day)} · Masuk ${clock(r.inAt)} WIB`),form);
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      const b=event.submitter;
      b.disabled=true;
      try {
        await api('/api/admin/correction',{id:r.id,day:r.day,outDay:outDay.value,time:time.value,reason:reason.value});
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
