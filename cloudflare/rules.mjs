export const THREE_HOURS = 3 * 60 * 60 * 1000;

const wibDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
});
export const workDate = (time) => wibDate.format(time);

export function monthRange(month, part) {
  if (typeof month!=='string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) ||
    !['full','first','second'].includes(part)) return null;
  const [year,number]=month.split('-').map(Number);
  const last=new Date(Date.UTC(year,number,0)).getUTCDate();
  return {from:month+(part==='second'?'-16':'-01'),to:month+'-'+(part==='first'?15:last)};
}

export function attendancePeriod(today,input) {
  return input.month!==undefined || input.part!==undefined
    ? monthRange(input.month,input.part)
    : periodFor(today,input.previous===true,input.monthly===true);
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
