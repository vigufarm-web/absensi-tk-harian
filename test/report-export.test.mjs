import assert from 'node:assert/strict';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { jsPDF } from 'jspdf';
import { autoTable } from 'jspdf-autotable';
import { attendanceMatrix, createAttendancePdf, createAttendanceWorkbook, durationLabel, matrixStates, totalMinutes,
  totalWorkdays, workMinutes } from '../public/report-export.js';

test('matriks menampilkan nol, satu dan dua absen serta menjumlahkan jam lengkap',async()=>{
  const person={code:'VIG-000001',name:'Bayu Uji',division:'Pisang',status:'active'};
  const registeredAt=Date.parse('2026-11-16T00:30:00+07:00');
  const roster=[{...person,registeredAt},{code:'VIG-000002',name:'Tari Uji',division:'Pisang',status:'active',registeredAt}];
  const row=(day,start,end)=>({...person,day,inAt:Date.parse(day+'T'+start+':00+07:00'),
    outAt:end?Date.parse(day+'T'+end+':00+07:00'):null,complete:Boolean(end)});
  const rows=[row('2026-11-17','07:05',null),row('2026-11-18','07:15','13:45'),row('2026-11-19','07:00','14:00')];
  rows[0].activity={in:{owner:'Bayu Uji',number:1,sameGps:true}};
  const report={from:'2026-11-15',to:'2026-11-21',today:'2026-11-20',rows,roster};
  const matrix=attendanceMatrix(report);
  assert.deepEqual(matrix.people[0].cells.map(cell=>cell.status),
    ['outside','absent','partial','complete','complete','absent','outside']);
  assert.equal(matrix.people[0].cells[3].text,'07:15\n13:45');
  assert.equal(matrix.people[1].cells[1].status,'absent');
  assert.equal(workMinutes(rows[0]),null);
  assert.equal(durationLabel(workMinutes(rows[1])),'6:30');
  assert.equal(durationLabel(totalMinutes(rows)),'13:30');
  assert.equal(totalWorkdays(rows.slice(0,2)),1.5);
  assert.equal(durationLabel(1630),'27:10');
  const filtered=attendanceMatrix({...report,onlyRecords:true,rows:[rows[0]]});
  assert.equal(filtered.people.length,1);
  assert.equal(filtered.people[0].cells[1].status,'outside');
  const archived=attendanceMatrix({...report,roster:[{...person,status:'inactive',registeredAt}]});
  assert.equal(archived.people[0].cells[1].status,'outside');
  assert.equal(archived.people[0].cells[3].status,'complete');

  const exported=await createAttendanceWorkbook(ExcelJS.Workbook,report).xlsx.writeBuffer();
  const reopened=new ExcelJS.Workbook();
  await reopened.xlsx.load(exported);
  const grid=reopened.getWorksheet('Matriks Harian');
  assert.equal(grid.getCell('F7').value,0);
  assert.equal(grid.getCell('F7').fill.fgColor.argb,'FF'+matrixStates.absent.color);
  assert.equal(grid.getCell('G7').fill.fgColor.argb,'FF'+matrixStates.partial.color);
  assert.equal(grid.getCell('H7').value,'07:15\n13:45');
  assert.equal(grid.getCell('D7').value,2.5);
  assert.equal(grid.getCell('C7').numFmt,'[h]:mm');
  assert.equal(grid.getCell('C7').value.toISOString(),'1899-12-30T13:30:00.000Z');
  const details=reopened.getWorksheet('Rincian');
  assert.equal(details.getCell('G7').value,null);
  assert.equal(details.getCell('G8').value.toISOString(),'1899-12-30T06:30:00.000Z');
  assert.match(details.getCell('I7').value,/HP Bayu Uji 1.*Tinjau GPS/);
  assert.equal(details.getCell('I7').fill.fgColor.argb,'FFFFE59B');
});

test('shift malam mencatat sembilan jam dan tanggal keluar di Excel serta PDF',async()=>{
  const row={code:'VIG-000001',name:'Security Uji',division:'Keamanan',day:'2026-11-12',complete:true,
    inAt:Date.parse('2026-11-12T23:00:00+07:00'),outAt:Date.parse('2026-11-13T08:00:00+07:00')};
  const report={from:'2026-11-12',to:'2026-11-13',rows:[row],onlyRecords:true};
  const matrix=attendanceMatrix(report);
  assert.equal(matrix.people[0].cells[0].text,'23:00\n08:00\n+1');
  assert.equal(matrix.people[0].minutes,540);
  assert.equal(matrix.people[0].workdays,1);
  const reopened=new ExcelJS.Workbook();
  await reopened.xlsx.load(await createAttendanceWorkbook(ExcelJS.Workbook,report).xlsx.writeBuffer());
  const detail=reopened.getWorksheet('Rincian');
  assert.equal(detail.getCell('F7').value.toISOString(),'2026-11-13T08:00:00.000Z');
  assert.equal(detail.getCell('F7').numFmt,'dd/mm/yyyy hh:mm');
  assert.equal(detail.getCell('G7').value.toISOString(),'1899-12-30T09:00:00.000Z');
  class UncompressedPdf extends jsPDF {
    constructor(options) { super({...options,compress:false}); }
  }
  const pdf=createAttendancePdf(UncompressedPdf,autoTable,report).output();
  assert.ok(pdf.includes('(08:00)') && pdf.includes('(9:00)') && pdf.includes('13 Nov 2026'));
});
