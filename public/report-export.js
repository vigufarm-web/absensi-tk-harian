const company='PT VIGU FARM INDONESIA';
const green='195C42', dark='173A2C', pale='EAF4EE';
const wibTime=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const wibDay=new Intl.DateTimeFormat('id-ID',{timeZone:'UTC',day:'numeric',month:'short',year:'numeric'});
const dayLabel=day=>wibDay.format(dayDate(day));
const dayDate=day=>new Date(day+'T00:00:00Z');
const timeLabel=value=>value==null?'':wibTime.format(value);
const excelTime=value=>{
  if (value==null) return null;
  const [hour,minute]=timeLabel(value).split(':').map(Number);
  return (hour*60+minute)/1440;
};
export const attendanceStatus=row=>row.complete?(row.corrected?'Lengkap - koreksi admin':'Lengkap'):'Belum lengkap';
export const summaryColumns=['Kode','Nama','Divisi','Hari masuk','Hari lengkap','Belum lengkap'];
export const attendanceColumns=['Tanggal','Jam masuk WIB','Jam keluar WIB','Status'];
const detailColumns=['Kode','Nama','Divisi',...attendanceColumns];

export function summarizeAttendance(rows,person) {
  const people=new Map();
  if (person) people.set(person.code,{...person,days:[],complete:0});
  for (const {code,name,division,day,complete} of rows) {
    if (!people.has(code)) people.set(code,{code,name,division,days:[],complete:0});
    const entry=people.get(code);
    entry.days.push(day);
    if (complete) entry.complete++;
  }
  return [...people.values()].sort((a,b)=>a.name.localeCompare(b.name,'id')||a.code.localeCompare(b.code));
}

export const summaryCells=entry=>[entry.code,entry.name,entry.division,entry.days.length,entry.complete,entry.days.length-entry.complete];

function reportContent({rows,from,to,person,filterText}) {
  const summary=summarizeAttendance(rows,person).map(summaryCells);
  const complete=rows.filter(row=>row.complete).length;
  return {summary,complete,title:person?'Rekap absensi karyawan':'Rekap absensi',
    period:`Periode ${dayLabel(from)} - ${dayLabel(to)} (WIB)`,
    scope:person?`${person.code} | ${person.name} | ${person.division}`:filterText};
}

function detailCells(row,date,time) {
  return [row.code,row.name,row.division,date(row.day),time(row.inAt),time(row.outAt),attendanceStatus(row)];
}

export function createAttendanceWorkbook(Workbook,report) {
  const {summary,complete,title,period,scope}=reportContent(report);
  const workbook=new Workbook();
  workbook.creator=company;
  workbook.title=title;
  function sheet(name,columns,widths,rows) {
    const ws=workbook.addWorksheet(name,{views:[{state:'frozen',ySplit:6}],
      pageSetup:{orientation:'landscape',paperSize:9,fitToPage:true,fitToWidth:1,fitToHeight:0,printTitlesRow:'6:6'}});
    widths.forEach((width,i)=>{ws.getColumn(i+1).width=width;});
    const top=[company,title,period,scope,`Hari masuk: ${report.rows.length}   |   Lengkap: ${complete}   |   Belum lengkap: ${report.rows.length-complete}`];
    for (const [i,text] of top.entries()) {
      const n=i+1;
      ws.mergeCells(n,1,n,columns.length);
      const cell=ws.getCell(n,1);
      cell.value=text||'';
      cell.font={name:'Calibri',size:n===2?19:11,bold:n===1||n===2||n===5,color:{argb:'FF'+(n===1?'FFFFFF':dark)}};
      cell.alignment={vertical:'middle',indent:1,wrapText:true};
      if (n===1||n===5) cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF'+(n===1?green:pale)}};
      ws.getRow(n).height=[23,29,20,24,22][i];
    }
    const head=ws.addRow(columns);
    head.height=24;
    head.eachCell(cell=>{
      cell.font={name:'Calibri',bold:true,color:{argb:'FFFFFFFF'}};
      cell.alignment={vertical:'middle',wrapText:true,indent:1};
      cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF'+green}};
    });
    for (const [i,values] of rows.entries()) {
      const row=ws.addRow(values);
      row.height=values[1]?.length>48?32:20;
      row.eachCell({includeEmpty:true},cell=>{
        cell.alignment={vertical:'middle',wrapText:true,indent:1};
        if (i%2===1) cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFF3F8F5'}};
      });
    }
    if (!rows.length) ws.addRow(['Belum ada absensi pada pilihan ini.']);
    ws.autoFilter={from:{row:6,column:1},to:{row:Math.max(6,6+rows.length),column:columns.length}};
    return ws;
  }
  sheet('Ringkasan',summaryColumns,[16,37,22,16,16,18],summary);
  const details=sheet('Rincian',detailColumns,[16,37,22,18,19,19,28],
    report.rows.map(row=>detailCells(row,dayDate,excelTime)));
  details.getColumn(4).numFmt='dd mmm yyyy';
  details.getColumn(5).numFmt='hh:mm';
  details.getColumn(6).numFmt='hh:mm';
  return workbook;
}

export function createAttendancePdf(Pdf,drawTable,report) {
  const {summary,complete,title,period,scope}=reportContent(report);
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
  function table(label,columns,body,widths,startY) {
    drawTable(doc,{
      head:[columns],body:body.length?body:[[{content:'Belum ada absensi pada pilihan ini.',colSpan:columns.length}]],
      startY,margin:{top:60,right:margin,bottom:15,left:margin},showHead:'everyPage',rowPageBreak:'avoid',
      styles:{font:'helvetica',fontSize:8.5,cellPadding:2.3,overflow:'linebreak',textColor:'#'+dark},
      headStyles:{fillColor:'#'+green,textColor:'#FFFFFF',fontStyle:'bold'},alternateRowStyles:{fillColor:'#F2F7F3'},
      columnStyles:Object.fromEntries(widths.map((cellWidth,i)=>[i,{cellWidth}])),
      willDrawPage(data) {
        header();
        const y=data.cursor.y;
        doc.setTextColor('#'+dark).setFont('helvetica','bold').setFontSize(10).text(label,margin,y-3);
      }
    });
  }
  table('Ringkasan per karyawan',summaryColumns,summary,[26,83,42,35,39,46],60);
  let startY=doc.lastAutoTable.finalY+12;
  if (startY>height-39) { doc.addPage(); startY=60; }
  table('Rincian harian',detailColumns,report.rows.map(row=>detailCells(row,dayLabel,timeLabel)),
    [25,66,37,34,31,31,47],startY);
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
  const name=`absensi-${report.person?report.person.code+'-':''}${report.from}-sd-${report.to}`;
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
