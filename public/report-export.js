const company='PT VIGU FARM INDONESIA';
const green='195C42', dark='173A2C', pale='EAF4EE';
const wibTime=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const wibDay=new Intl.DateTimeFormat('id-ID',{timeZone:'UTC',day:'numeric',month:'short',year:'numeric'});
const weekday=new Intl.DateTimeFormat('id-ID',{timeZone:'UTC',weekday:'short'});
const localDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'});
const dayLabel=day=>wibDay.format(dayDate(day));
const dayDate=day=>new Date(day+'T00:00:00Z');
const timeLabel=value=>value==null?'':wibTime.format(value);
const checkoutDate=row=>row.outAt==null?null:localDay.format(row.outAt);
const overnight=row=>row.outAt!=null && checkoutDate(row)!==row.day;
export const checkoutLabel=row=>overnight(row)?`${timeLabel(row.outAt)} (${dayLabel(checkoutDate(row))})`:timeLabel(row.outAt);
const excelTime=value=>{
  if (value==null) return null;
  const [hour,minute]=timeLabel(value).split(':').map(Number);
  return (hour*60+minute)/1440;
};
export const attendanceStatus=row=>row.complete?(row.corrected?'Lengkap - koreksi admin':'Lengkap'):'Belum lengkap';
export const workMinutes=row=>row.complete && Number.isFinite(row.inAt) && Number.isFinite(row.outAt) && row.outAt>=row.inAt
  ? Math.floor((row.outAt-row.inAt)/60_000):null;
export const totalMinutes=rows=>rows.reduce((total,row)=>total+(workMinutes(row)??0),0);
const workdays=row=>(Number(row.inAt!=null)+Number(row.outAt!=null))/2;
export const totalWorkdays=rows=>rows.reduce((total,row)=>total+workdays(row),0);
export const formatWorkdays=new Intl.NumberFormat('id-ID',{maximumFractionDigits:1}).format;
export const durationLabel=minutes=>minutes==null?'':`${Math.floor(minutes/60)}:${String(minutes%60).padStart(2,'0')}`;
const excelDuration=minutes=>minutes==null?null:minutes/1440;
export const summaryColumns=['Kode','Nama','Divisi','Hari masuk','Hari lengkap','Belum lengkap','Total jam kerja','Hari kerja'];
export const attendanceColumns=['Tanggal','Jam masuk WIB','Jam keluar WIB','Durasi kerja','Status'];
const detailColumns=['Kode','Nama','Divisi',...attendanceColumns,'Aktivitas'];

export function activityLines(row) {
  const lines=[];
  for (const [phase,label,time] of [['in','Masuk',row.inAt],['out','Keluar',row.outAt]]) {
    if (time==null) continue;
    const item=row.activity?.[phase];
    let text=phase==='out' && row.corrected?'Koreksi admin':'Perangkat belum terekam';
    if (item) {
      text=`HP ${item.owner} ${item.number}`;
      if (item.sameGps) text+=' (Tinjau GPS: koordinat identik di perangkat berbeda)';
    }
    lines.push({text:`${label}: ${text}`,warning:Boolean(item?.sameGps)});
  }
  return lines;
}

export const matrixStates={
  absent:{text:'0 · Belum absen',color:'FADBD8',ink:'8D2323'},
  partial:{text:'1 · Satu kali absen',color:'FFE59B',ink:'5F4100'},
  complete:{text:'2 · Masuk dan keluar',color:'E7F4EA',ink:'173A2C'},
  outside:{text:'– · Di luar cakupan',color:'F0F2F3',ink:'63706B'}
};
export const matrixColumns=['Kode','Nama','Total jam kerja','Hari kerja'];

export function attendanceMatrix({from,to,today=localDay.format(Date.now()),rows,roster=[],onlyRecords=false}) {
  const days=[];
  const last=dayDate(to);
  for (let date=dayDate(from);date<=last;date.setUTCDate(date.getUTCDate()+1)) {
    days.push({day:date.toISOString().slice(0,10),date:date.getUTCDate(),weekday:weekday.format(date)});
  }
  const people=new Map(roster.filter(p=>!onlyRecords && p.status==='active' &&
    (!p.registeredAt || localDay.format(p.registeredAt)<=to)).map(p=>[p.code,{...p,records:new Map()}]));
  const known=new Map(roster.map(p=>[p.code,p]));
  for (const row of rows) {
    if (!people.has(row.code)) people.set(row.code,{...row,...known.get(row.code),records:new Map()});
    people.get(row.code).records.set(row.day,row);
  }
  return {days,people:[...people.values()].sort(comparePeople).map(entry=>{
    const since=entry.registeredAt?localDay.format(entry.registeredAt):'';
    const cells=days.map(({day})=>{
      const row=entry.records.get(day);
      if (row) return {status:row.complete?'complete':'partial',
        text:[timeLabel(row.inAt),timeLabel(row.outAt),overnight(row)?'+1':''].filter(Boolean).join('\n')};
      const eligible=!onlyRecords && entry.status!=='inactive' && day<=today && day>=since;
      return eligible?{status:'absent',text:'0'}:{status:'outside',text:'—'};
    });
    const records=[...entry.records.values()];
    return {...entry,cells,minutes:totalMinutes(records),workdays:totalWorkdays(records)};
  })};
}

const comparePeople=(a,b)=>a.name.localeCompare(b.name,'id')||a.code.localeCompare(b.code);

export function summarizeAttendance(rows) {
  const people=new Map();
  for (const row of rows) {
    const {code,name,division,day,complete}=row;
    if (!people.has(code)) people.set(code,{code,name,division,days:[],complete:0,minutes:0,workdays:0});
    const entry=people.get(code);
    entry.days.push(day);
    if (complete) entry.complete++;
    entry.minutes+=workMinutes(row)??0;
    entry.workdays+=workdays(row);
  }
  return [...people.values()].sort(comparePeople);
}

export const summaryCells=(entry,format=durationLabel,days=formatWorkdays)=>[entry.code,entry.name,entry.division,entry.days.length,entry.complete,
  entry.days.length-entry.complete,format(entry.minutes),days(entry.workdays)];

function reportContent({rows,from,to,filterText,roster,onlyRecords}) {
  const summary=summarizeAttendance(rows);
  if (roster && !onlyRecords) {
    const included=new Set(summary.map(entry=>entry.code));
    for (const entry of roster) if (entry.status==='active' && !included.has(entry.code) &&
        (!entry.registeredAt || localDay.format(entry.registeredAt)<=to)) {
      summary.push({...entry,days:[],complete:0,minutes:0,workdays:0});
    }
    summary.sort(comparePeople);
  }
  const complete=rows.filter(row=>row.complete).length;
  return {summary,complete,title:'Rekap absensi',
    period:`Periode ${dayLabel(from)} - ${dayLabel(to)} (WIB)`,
    scope:filterText};
}

function detailCells(row,date,time,duration,checkout=checkoutLabel) {
  return [row.code,row.name,row.division,date(row.day),time(row.inAt),checkout(row),duration(workMinutes(row)),attendanceStatus(row),
    activityLines(row).map(line=>line.text).join('\n')];
}

export function createAttendanceWorkbook(Workbook,report) {
  const {summary,complete,title,period,scope}=reportContent(report);
  const matrix=attendanceMatrix(report);
  const workbook=new Workbook();
  workbook.creator=company;
  workbook.title=title;
  function sheet(name,columns,widths,rows,grid=false) {
    const ws=workbook.addWorksheet(name,{views:[{state:'frozen',xSplit:grid?matrixColumns.length:0,ySplit:6}],
      pageSetup:{orientation:'landscape',paperSize:9,fitToPage:true,fitToWidth:1,fitToHeight:0,printTitlesRow:'6:6'}});
    widths.forEach((width,i)=>{ws.getColumn(i+1).width=width;});
    const note=grid?'Merah: 0 | Kuning: 1 scan | Hijau: lengkap | –: di luar cakupan | +1: keluar hari berikutnya'
      :`Hari masuk: ${report.rows.length}   |   Lengkap: ${complete}   |   Belum lengkap: ${report.rows.length-complete}`;
    const top=[company,title,period,scope,note];
    for (const [i,text] of top.entries()) {
      const n=i+1;
      ws.mergeCells(n,1,n,columns.length);
      const cell=ws.getCell(n,1);
      cell.value=text||'';
      cell.font={name:'Calibri',size:n===2?19:11,bold:n===1||n===2||n===5,color:{argb:'FF'+(n===1?'FFFFFF':dark)}};
      cell.alignment={vertical:'middle',indent:1,wrapText:true};
      if (n===1||n===5) cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF'+(n===1?green:pale)}};
      ws.getRow(n).height=[23,29,20,24,grid?34:22][i];
    }
    const head=ws.addRow(columns);
    head.height=grid?30:24;
    head.eachCell(cell=>{
      cell.font={name:'Calibri',bold:true,color:{argb:'FFFFFFFF'}};
      cell.alignment={vertical:'middle',wrapText:true,indent:1};
      cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF'+green}};
    });
    for (const [i,values] of rows.entries()) {
      const row=ws.addRow(values);
      const activity=columns.at(-1)==='Aktivitas'?values.at(-1):'';
      row.height=activity?Math.max(32,activity.split('\n').reduce((sum,line)=>sum+Math.ceil(line.length/49),0)*15):grid||values[1]?.length>48?32:20;
      row.eachCell({includeEmpty:true},cell=>{
        cell.alignment={vertical:'middle',wrapText:true,indent:1};
        if (i%2===1) cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFF3F8F5'}};
      });
    }
    if (!rows.length) ws.addRow(['Belum ada absensi pada pilihan ini.']);
    ws.autoFilter={from:{row:6,column:1},to:{row:Math.max(6,6+rows.length),column:columns.length}};
    return ws;
  }
  if (matrix.days.length) {
    const grid=sheet('Matriks Harian',[...matrixColumns,...matrix.days.map(day=>`${day.date}\n${day.weekday}`)],
      [16,33,18,12,...matrix.days.map(()=>8)],matrix.people.map(p=>[p.code,p.name,excelDuration(p.minutes),p.workdays,
        ...p.cells.map(c=>c.status==='absent'?0:c.text)]),true);
    grid.getColumn(3).numFmt='[h]:mm';
    grid.getColumn(4).numFmt='0.0';
    for (const [i,person] of matrix.people.entries()) for (const [j,cell] of person.cells.entries()) {
      const style=matrixStates[cell.status], target=grid.getCell(i+7,j+matrixColumns.length+1);
      target.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF'+style.color}};
      target.font={name:'Calibri',size:10,color:{argb:'FF'+style.ink}};
      target.alignment={horizontal:'center',vertical:'middle',wrapText:true};
      if (cell.text.endsWith('\n+1')) grid.getRow(i+7).height=46;
    }
  }
  const totals=sheet('Ringkasan',summaryColumns,[16,37,22,16,16,18,19,14],summary.map(entry=>summaryCells(entry,excelDuration,days=>days)));
  totals.getColumn(7).numFmt='[h]:mm';
  totals.getColumn(8).numFmt='0.0';
  const details=sheet('Rincian',detailColumns,[16,37,22,18,19,19,18,28,56],
    report.rows.map(row=>detailCells(row,dayDate,excelTime,excelDuration,r=>overnight(r)?
      new Date(`${checkoutDate(r)}T${timeLabel(r.outAt)}:00Z`):excelTime(r.outAt))));
  details.getColumn(4).numFmt='dd mmm yyyy';
  details.getColumn(5).numFmt='hh:mm';
  details.getColumn(6).numFmt='hh:mm';
  details.getColumn(7).numFmt='[h]:mm';
  for (const [i,row] of report.rows.entries()) {
    if (overnight(row)) details.getCell(i+7,6).numFmt='dd/mm/yyyy hh:mm';
    if (activityLines(row).some(line=>line.warning)) details.getCell(i+7,9).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFFFE59B'}};
  }
  return workbook;
}

export function createAttendancePdf(Pdf,drawTable,report) {
  const {summary,complete,title,period,scope}=reportContent(report);
  const matrix=attendanceMatrix(report);
  const doc=new Pdf({orientation:'landscape',unit:'mm',format:'a4',compress:true});
  doc.setProperties({title,author:company,subject:period});
  const width=doc.internal.pageSize.getWidth();
  const height=doc.internal.pageSize.getHeight();
  const margin=13;
  const painted=new Set();
  function header() {
    const page=doc.getCurrentPageInfo().pageNumber;
    if (painted.has(page)) return;
    painted.add(page);
    doc.setFillColor('#'+green).rect(0,0,width,21,'F');
    doc.setTextColor('#FFFFFF').setFont('helvetica','bold').setFontSize(8).text(company,margin,8);
    doc.setFontSize(17).text(title,margin,16);
    doc.setTextColor('#'+dark).setFont('helvetica','normal').setFontSize(9);
    doc.text(period,margin,28);
    if (scope) doc.text(doc.splitTextToSize(scope,width-2*margin),margin,34);
    doc.setFillColor('#'+pale).roundedRect(margin,41,width-2*margin,9,2,2,'F');
    doc.setFont('helvetica','bold').text(`Hari masuk ${report.rows.length}     Lengkap ${complete}     Belum lengkap ${report.rows.length-complete}`,margin+3,47);
  }
  function table(label,columns,body,widths,startY,grid=false) {
    drawTable(doc,{
      head:[columns],body:body.length?body:[[{content:'Belum ada absensi pada pilihan ini.',colSpan:columns.length}]],
      startY,margin:{top:60,right:margin,bottom:15,left:margin},showHead:'everyPage',rowPageBreak:'avoid',
      tableWidth:grid?widths.reduce((sum,value)=>sum+value,0):'auto',
      styles:{font:'helvetica',fontSize:grid?7.5:8.5,cellPadding:grid?1.6:2.3,overflow:'linebreak',textColor:'#'+dark},
      headStyles:{fillColor:'#'+green,textColor:'#FFFFFF',fontStyle:'bold'},alternateRowStyles:{fillColor:'#F2F7F3'},
      columnStyles:Object.fromEntries(widths.map((cellWidth,i)=>[i,{cellWidth}])),
      willDrawPage(data) {
        header();
        const y=data.cursor.y;
        doc.setTextColor('#'+dark).setFont('helvetica','bold').setFontSize(10).text(label,margin,y-3);
        if (grid) {
          doc.setFont('helvetica','normal').setFontSize(8).text('Merah: 0 | Kuning: 1 scan | Hijau: lengkap | –: di luar cakupan | +1: keluar besoknya',
            width-margin,y-3,{align:'right'});
        }
      }
    });
  }
  for (let index=0;matrix.people.length && index<matrix.days.length;) {
    if (index) doc.addPage();
    let end=index+1;
    while (end<matrix.days.length && ![1,16].includes(matrix.days[end].date)) end++;
    const days=matrix.days.slice(index,end);
    const values=matrix.people.map(p=>[p.code,p.name,durationLabel(p.minutes),formatWorkdays(p.workdays),...p.cells.slice(index,end).map(cell=>{
      const style=matrixStates[cell.status];
      return {content:cell.text,styles:{fillColor:'#'+style.color,textColor:'#'+style.ink,halign:'center'}};
    })]);
    const dateWidth=Math.min(17,(width-2*margin-99)/days.length);
    table(`Matriks ${dayLabel(days[0].day)} - ${dayLabel(days.at(-1).day)}`,['Kode','Nama','Total\njam','Hari\nkerja',
      ...days.map(d=>`${d.date}\n${d.weekday}`)],values,[22,44,17,16,...days.map(()=>dateWidth)],60,true);
    index=end;
  }
  if (matrix.people.length && matrix.days.length) doc.addPage();
  table('Ringkasan per karyawan',summaryColumns,summary.map(entry=>summaryCells(entry)),[24,54,31,29,31,34,39,29],60);
  let startY=doc.lastAutoTable.finalY+12;
  if (startY>height-39) { doc.addPage(); startY=60; }
  const details=report.rows.map(row=>{
    const values=detailCells(row,dayLabel,timeLabel,durationLabel);
    if (activityLines(row).some(line=>line.warning)) values[8]={content:values[8],styles:{fillColor:'#FFE59B'}};
    return values;
  });
  table('Rincian harian',detailColumns,details,
    [22,36,27,24,21,21,24,31,65],startY);
  const pages=doc.getNumberOfPages();
  for (let page=1;page<=pages;page++) {
    doc.setPage(page).setDrawColor('#C4D9CA').line(margin,height-11,width-margin,height-11);
    doc.setTextColor('#53675D').setFont('helvetica','normal').setFontSize(8);
    doc.text(company,margin,height-6);
    doc.text(`Halaman ${page} / ${pages}`,width-margin,height-6,{align:'right'});
  }
  return doc;
}

const scripts=new Map();
function loadScript(filename) {
  if (!scripts.has(filename)) {
    const relative=document.body.dataset.page==='admin'?'../vendor/':'./vendor/';
    scripts.set(filename,new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src=new URL(relative+filename,document.baseURI).href;
      script.onload=resolve;
      script.onerror=()=>{script.remove(); scripts.delete(filename); reject(Error('Pustaka unduhan belum bisa dimuat. Coba lagi.'));};
      document.head.append(script);
    }));
  }
  return scripts.get(filename);
}

export async function downloadAttendance(format,report) {
  const name=`absensi-${report.from}-sd-${report.to}`;
  let blob;
  if (format==='xlsx') {
    await loadScript('exceljs.min.js');
    const workbook=createAttendanceWorkbook(window.ExcelJS.Workbook,report);
    blob=new Blob([await workbook.xlsx.writeBuffer()],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  } else if (format==='pdf') {
    await loadScript('jspdf.umd.min.js');
    await loadScript('jspdf.plugin.autotable.min.js');
    const doc=createAttendancePdf(window.jspdf.jsPDF,(pdf,config)=>pdf.autoTable(config),report);
    blob=doc.output('blob');
  } else throw Error('Format unduhan tidak tersedia.');
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');
  link.href=url;
  link.download=`${name}.${format}`;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
