export const THREE_HOURS = 3 * 60 * 60 * 1000;

const wibDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
});
export const workDate = (time) => wibDate.format(time);
const dateMs=86_400_000;
export const adjacentDay=(day,offset)=>new Date(Date.parse(day+'T00:00:00Z')+offset*dateMs).toISOString().slice(0,10);
export function securityScanPlan(now,today,current,prior,{shiftChoice,shiftDay}) {
  const late=now>=Date.parse(today+'T21:00:00+07:00');
  const priorOutToday=prior?.out_at>=Date.parse(today+'T00:00:00+07:00');
  if (shiftChoice!==undefined) {
    if (shiftDay!==today || !['night','regular'].includes(shiftChoice) ||
      (!late && (shiftChoice==='night' || !priorOutToday))) return {action:'expired'};
    if (current) return {action:current.out_at===null?'started':'complete',row:current};
    if (prior?.out_at===null) return {action:'expired'};
    return {nightShift:shiftChoice==='night'};
  }
  if (current) return {};
  if (prior?.out_at===null) return {previous:prior};
  if (late) return {action:'ask-night'};
  if (priorOutToday) return {action:'night-complete',row:prior};
  return {};
}

export const todayAttendanceSql=`SELECT p.name, a.in_at, a.out_at,
  (SELECT out_at FROM attendance WHERE person_id=p.id AND day=? AND out_at>=?) AS previous_out
  FROM people p LEFT JOIN attendance a ON a.person_id=p.id AND a.day=?`;

export function todayAttendance(name,day,row) {
  const outAt=row?.out_at??row?.previous_out??null;
  return {name,day,inAt:row?.in_at??null,outAt,
    ...(outAt!==null && row.out_at==null?{outPreviousShift:true}:{})};
}

export function monthRange(month, part) {
  if (typeof month!=='string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) ||
    !['full','first','second'].includes(part)) return null;
  const [year,number]=month.split('-').map(Number);
  const last=new Date(Date.UTC(year,number,0)).getUTCDate();
  return {from:month+(part==='second'?'-16':'-01'),to:month+'-'+(part==='first'?15:last)};
}

export const nameMatchSql='lower(trim(name))=lower(?)';
export const bankMatchSql="replace(replace(trim(bank),' ',''),'-','')=nullif(?,'')";
export const duplicatePeopleSql=`SELECT max(${nameMatchSql}) AS sameName, max(${bankMatchSql}) AS sameBank
  FROM people WHERE id<>?`;

export function duplicatePersonWarning(match) {
  const fields=[];
  if (match?.sameName) fields.push('Nama lengkap sama.');
  if (match?.sameBank) fields.push('Nomor rekening sama.');
  return fields.length?fields.join(' ')+' Periksa data karyawan, lalu tandai sudah diperiksa jika tetap ingin menyimpan.':null;
}

export const validDeviceId=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value);
export const positionKey=position=>`${position.lat.toFixed(6)},${position.lng.toFixed(6)}`;

export const saveScanDeviceSql=(guard='1')=>`INSERT INTO scan_devices(device_key,owner_id,number)
  SELECT ?,?,coalesce((SELECT max(number) FROM scan_devices WHERE owner_id=?),0)+1
  WHERE ${guard} ON CONFLICT(device_key) DO NOTHING`;

export const scanActivitySql=`SELECT s.person_id,s.day,s.phase,p.name AS device_owner,d.number,
  EXISTS(SELECT 1 FROM attendance_scans nearby WHERE nearby.day=s.day AND nearby.gps_key=s.gps_key
    AND nearby.device_key<>s.device_key) AS same_gps
  FROM attendance_scans s JOIN scan_devices d ON d.device_key=s.device_key JOIN people p ON p.id=d.owner_id
  WHERE s.day BETWEEN ? AND ?`;

export function withScanActivity(rows,scans) {
  const byAttendance=new Map();
  for (const scan of scans) {
    const key=scan.person_id+':'+scan.day;
    if (!byAttendance.has(key)) byAttendance.set(key,{});
    byAttendance.get(key)[scan.phase]={owner:scan.device_owner,number:scan.number,sameGps:Boolean(scan.same_gps)};
  }
  return rows.map(row=>({...row,activity:byAttendance.get(row.id+':'+row.day)??{}}));
}

export function periodFor(date, previous = false, monthly = false) {
  let [year, month, day] = date.split('-').map(Number);
  if (monthly) {
    if (previous && --month === 0) { month = 12; --year; }
    const prefix = `${year}-${String(month).padStart(2, '0')}-`;
    return { from: prefix + '01', to: prefix + new Date(Date.UTC(year, month, 0)).getUTCDate() };
  }
  if (previous) {
    if (day > 15) day = 1;
    else {
      day = 16;
      if (--month === 0) { month = 12; --year; }
    }
  }
  const prefix = `${year}-${String(month).padStart(2, '0')}-`;
  const end = day <= 15 ? 15 : new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: prefix + (day <= 15 ? '01' : '16'), to: prefix + end };
}

const numeric = (v) => typeof v === 'number' && Number.isFinite(v);
export const validPoint = (lat, lng) =>
  numeric(lat) && Math.abs(lat) <= 90 && numeric(lng) && Math.abs(lng) <= 180;

export function distanceMeters(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2;
  return 12_742_017.6 * Math.asin(Math.sqrt(Math.min(1, a)));
}

export function locationStatus(zone, position, now) {
  if (!zone) return 'unconfigured';
  const { lat, lng, accuracy, timestamp } = position ?? {};
  if (!validPoint(lat, lng) || !numeric(accuracy) || accuracy <= 0 ||
    !numeric(timestamp) || timestamp > now + 5000 || now - timestamp > 30_000) return 'stale';
  const distance = distanceMeters(zone.lat, zone.lng, lat, lng);
  if (distance > zone.radius) return 'outside';
  if (accuracy > 35 || distance + accuracy > zone.radius) return 'uncertain';
  return 'inside';
}

export function nextScan(record, now) {
  if (!record) return 'in';
  if (record.outAt != null) return 'complete';
  return now - record.inAt < THREE_HOURS ? 'early' : 'out';
}
