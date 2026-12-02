import { adjacentDay } from './rules.mjs';

const maxArchives=4;
const maxRows=10_000;
const reportSql=`SELECT a.day,a.in_at,a.out_at,p.id,p.name,p.division,
  EXISTS(SELECT 1 FROM corrections c WHERE c.person_id=a.person_id AND c.day=a.day) AS corrected
  FROM attendance a JOIN people p ON p.id=a.person_id
  WHERE a.day BETWEEN ? AND ? LIMIT ${maxRows+1}`;
const activitySql=`SELECT s.person_id,s.day,s.phase,p.name AS device_owner,d.number,s.gps_key,s.device_key
  FROM attendance_scans s JOIN scan_devices d ON d.device_key=s.device_key JOIN people p ON p.id=d.owner_id
  WHERE s.day BETWEEN ? AND ?`;
const rowKey=(id,day)=>JSON.stringify([id,day]);

function reportSources(env,from,to,today,parseDay,problem) {
  let archives;
  try {
    archives=JSON.parse(env.ABSENSI_ARCHIVES??'[]');
    if (!Array.isArray(archives) || archives.length>maxArchives) throw Error('Jumlah arsip');
    const slots=new Set();
    const lastClosedDay=adjacentDay(today,-2);
    archives=archives.map(({slot,from:start,to:end})=>{
      const db=env['ABSENSI_ARCHIVE_'+slot];
      if (!Number.isInteger(slot) || slot<1 || slot>maxArchives || slots.has(slot) ||
          !db || db===env.ABSENSI_DB || parseDay(start)>parseDay(end) || end>lastClosedDay)
        throw Error('Slot atau rentang');
      slots.add(slot);
      return {db,from:start,to:end};
    }).sort((a,b)=>a.from.localeCompare(b.from));
    if (archives.some((archive,i)=>i>0 && archives[i-1].to>=archive.from))
      throw Error('Rentang tumpang tindih');
  } catch {
    problem(503,'Pengaturan arsip absensi tidak valid. Hubungi admin.');
  }
  const sources=archives.filter(archive=>archive.from<=to && archive.to>=from)
    .map(archive=>({...archive,from:archive.from<from?from:archive.from,to:archive.to>to?to:archive.to}));
  sources.push({db:env.ABSENSI_DB,from,to});
  return sources;
}

export async function attendanceReport(env,from,to,today,parseDay,problem) {
  const sources=reportSources(env,from,to,today,parseDay,problem);
  const batches=await Promise.all(sources.map(async ({db,from,to})=>{
    const {results:rows}=await db.prepare(reportSql).bind(from,to).all();
    if (rows.length>maxRows) problem(422,'Pilih rentang yang lebih pendek.');
    const scans=rows.length?(await db.prepare(activitySql).bind(from,to).all()).results:[];
    return {rows,scans};
  }));
  const rowsByKey=new Map(), scansByKey=new Map();
  for (const {rows,scans} of batches) {
    // The active record and its activity take precedence while a verified copy exists in both databases.
    for (const row of rows) {
      const key=rowKey(row.id,row.day);
      rowsByKey.set(key,row);
      scansByKey.delete(key);
    }
    for (const scan of scans) {
      const key=rowKey(scan.person_id,scan.day);
      if (!scansByKey.has(key)) scansByKey.set(key,[]);
      scansByKey.get(key).push(scan);
    }
  }
  if (rowsByKey.size>maxRows) problem(422,'Pilih rentang yang lebih pendek.');
  const activity=[...scansByKey.values()].flat();
  const devicesByLocation=new Map();
  for (const scan of activity) {
    const key=rowKey(scan.gps_key,scan.day);
    if (!devicesByLocation.has(key)) devicesByLocation.set(key,new Set());
    devicesByLocation.get(key).add(scan.device_key);
  }
  for (const scan of activity) {
    scan.same_gps=devicesByLocation.get(rowKey(scan.gps_key,scan.day)).size>1;
  }
  const rows=[...rowsByKey.values()].sort((a,b)=>b.day.localeCompare(a.day)||a.name.localeCompare(b.name,'id')||a.id-b.id);
  return {rows,activity};
}
