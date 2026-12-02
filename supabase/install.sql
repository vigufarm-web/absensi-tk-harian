begin;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists absensi_tkh;
revoke all on schema absensi_tkh from public, anon, authenticated;

create table if not exists absensi_tkh.admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);
create table if not exists absensi_tkh.people (
  id bigint generated always as identity primary key,
  name text not null, division text not null, photo text not null, bank text,
  registered_at timestamptz not null default now(),
  status text not null default 'pending' check(status in ('pending','active','inactive','returned')),
  note text, card text unique, pin_hash text
);
create table if not exists absensi_tkh.attendance (
  person_id bigint not null references absensi_tkh.people(id),
  day date not null, in_at timestamptz not null, out_at timestamptz,
  primary key(person_id,day)
);
alter table absensi_tkh.attendance add column if not exists night_shift boolean not null default false;
create index if not exists attendance_day on absensi_tkh.attendance(day);
create table if not exists absensi_tkh.scan_devices (
  device_key text primary key, owner_id bigint not null references absensi_tkh.people(id),
  number integer not null check(number>0), unique(owner_id,number)
);
create table if not exists absensi_tkh.attendance_scans (
  person_id bigint not null, day date not null, phase text not null check(phase in ('in','out')),
  device_key text not null references absensi_tkh.scan_devices(device_key), gps_key text not null,
  primary key(person_id,day,phase), foreign key(person_id,day) references absensi_tkh.attendance(person_id,day)
);
create index if not exists attendance_scans_location on absensi_tkh.attendance_scans(day,gps_key,device_key);
create table if not exists absensi_tkh.scan_secret (
  slot boolean primary key check(slot), secret text not null
);
insert into absensi_tkh.scan_secret values(true,encode(extensions.gen_random_bytes(32),'hex')) on conflict(slot) do nothing;
create table if not exists absensi_tkh.office (
  slot boolean primary key default true check(slot),
  lat double precision not null, lng double precision not null, radius double precision not null
);
create table if not exists absensi_tkh.corrections (
  id bigint generated always as identity primary key,
  person_id bigint not null, day date not null, previous_out timestamptz, new_out timestamptz not null,
  reason text not null, actor uuid not null, time timestamptz not null default now(),
  foreign key(person_id,day) references absensi_tkh.attendance(person_id,day)
);
create table if not exists absensi_tkh.limits (
  key text primary key, count integer not null, expires timestamptz not null
);
revoke all on all tables in schema absensi_tkh from public, anon, authenticated;
revoke all on all sequences in schema absensi_tkh from public, anon, authenticated;

create or replace function absensi_tkh.fail(code integer, message text)
returns jsonb language sql immutable set search_path='' as
$$ select jsonb_build_object('status',code,'error',message) $$;

create or replace function absensi_tkh.code(id bigint)
returns text language sql immutable set search_path='' as
$$ select 'VIG-' || lpad(id::text,greatest(6,length(id::text)),'0') $$;

create or replace function absensi_tkh.millis(t timestamptz)
returns bigint language sql immutable strict set search_path='' as
$$ select trunc(extract(epoch from t)*1000)::bigint $$;

create or replace function absensi_tkh.card()
returns text language sql volatile set search_path='' as
$$ select 'TKH1:' || translate(encode(extensions.gen_random_bytes(24),'base64'),'+/','-_') $$;

create or replace function absensi_tkh.take_limit(limit_key text, cap integer, span interval, moment timestamptz)
returns boolean language plpgsql set search_path='' as $$
declare used integer;
begin
  insert into absensi_tkh.limits as l values(limit_key,1,moment+span)
  on conflict(key) do update set
    count = case when l.expires <= moment then 1 else least(l.count+1,cap+1) end,
    expires = case when l.expires <= moment then moment+span else l.expires end
  returning count into used;
  return used <= cap;
end;
$$;

create or replace function public.absensi_tkh_v1(operation text, payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  moment timestamptz := clock_timestamp();
  work_day date := (moment at time zone 'Asia/Jakarta')::date;
  midnight timestamptz := work_day::timestamp at time zone 'Asia/Jakarta';
  from_day date; to_day date; anchor date;
  duplicate_warning text;
  divisions text[] := array['Pisang','Padi','Infra','GIS','Kantor & Gudang','Keamanan','Lainnya'];
  person absensi_tkh.people%rowtype;
  attendance_row absensi_tkh.attendance%rowtype;
  prior_row absensi_tkh.attendance%rowtype;
  office_row absensi_tkh.office%rowtype;
  person_id_arg bigint;
  person_name text := trim(payload->>'name');
  division_arg text := payload->>'division';
  bank_arg text := regexp_replace(coalesce(payload->>'bank',''),'[ -]','','g');
  note_arg text := left(trim(coalesce(payload->>'note','')),300);
  photo_arg text := payload->>'photo';
  card_arg text := payload->>'card';
  device_arg text := payload->>'deviceId';
  device_key_arg text;
  gps_key_arg text;
  mode_arg text := payload->>'mode';
  shift_choice text := payload->>'shiftChoice';
  late_scan boolean := (moment at time zone 'Asia/Jakarta')::time>=time '21:00';
  prior_out_today boolean;
  next_action text;
  actor_id uuid := auth.uid();
  rows_result jsonb;
  lat_arg double precision; lng_arg double precision; accuracy_arg double precision;
  radius_arg double precision; distance double precision;
  measurement_at timestamptz; checkout_at timestamptz;
begin
  if operation is null or jsonb_typeof(payload) is distinct from 'object' then
    return absensi_tkh.fail(400,'Permintaan tidak valid.');
  end if;
  if operation='public' then return jsonb_build_object('divisions',divisions); end if;

  if operation in ('scan','check') then
    if card_arg is null or card_arg !~ '^TKH1:[A-Za-z0-9_-]{32}$' then
      return absensi_tkh.fail(404,'QR tidak dikenali.');
    end if;
    select * into person from absensi_tkh.people
      where card=card_arg and status='active' for update;
    if person.id is null then return absensi_tkh.fail(404,'QR tidak aktif atau tidak dikenali.'); end if;

    if operation='check' then
      select * into attendance_row from absensi_tkh.attendance where person_id=person.id and day=work_day;
      if attendance_row.out_at is null then
        select out_at into checkout_at from absensi_tkh.attendance
          where person_id=person.id and day=work_day-1 and out_at>=midnight;
      end if;
      return jsonb_build_object('name',person.name,'day',work_day,'inAt',absensi_tkh.millis(attendance_row.in_at),
        'outAt',absensi_tkh.millis(coalesce(attendance_row.out_at,checkout_at))) ||
        case when checkout_at is not null then jsonb_build_object('outPreviousShift',true) else '{}'::jsonb end;
    else
      select * into office_row from absensi_tkh.office where slot;
      if office_row.slot is null then return absensi_tkh.fail(422,'Area absensi belum ditetapkan admin.'); end if;
      lat_arg := (payload #>> '{position,lat}')::double precision;
      lng_arg := (payload #>> '{position,lng}')::double precision;
      accuracy_arg := (payload #>> '{position,accuracy}')::double precision;
      measurement_at := to_timestamp((payload #>> '{position,timestamp}')::double precision / 1000);
      if lat_arg is null or lng_arg is null or accuracy_arg is null or measurement_at is null or
        lat_arg not between -90 and 90 or lng_arg not between -180 and 180 or accuracy_arg<=0 or
        measurement_at < moment-interval '30 sec' or measurement_at > moment+interval '5 sec' then
        return absensi_tkh.fail(422,'Posisi belum terbaca. Absensi wajib di area kantor. Aktifkan lokasi, lalu coba lagi.');
      end if;
      distance := 12742017.6 * asin(sqrt(least(1,
        sin(radians(lat_arg-office_row.lat)/2)^2 + cos(radians(office_row.lat))*cos(radians(lat_arg))*
        sin(radians(lng_arg-office_row.lng)/2)^2)));
      if distance > office_row.radius then return absensi_tkh.fail(422,'Absensi wajib di area kantor.'); end if;
      if accuracy_arg > 35 or distance + accuracy_arg > office_row.radius then
        return absensi_tkh.fail(422,'Absensi wajib di area kantor. Dekati bagian tengah area atau coba dari tempat yang lebih terbuka.');
      end if;
      select * into attendance_row from absensi_tkh.attendance
        where person_id=person.id and day=work_day;
      if person.division='Keamanan' then
        select * into prior_row from absensi_tkh.attendance where person_id=person.id and day=work_day-1 and night_shift;
        prior_out_today := coalesce(prior_row.out_at>=midnight,false);
        if payload ? 'shiftChoice' then
          if (payload->>'shiftDay') is distinct from work_day::text or shift_choice is null or
            shift_choice not in ('night','regular') or (not late_scan and (shift_choice='night' or not prior_out_today)) then
            return absensi_tkh.fail(409,'Pilihan shift kedaluwarsa. Scan ulang.');
          end if;
          if attendance_row.in_at is not null then
            next_action := case when attendance_row.out_at is null then 'started' else 'complete' end;
          elsif prior_row.in_at is not null and prior_row.out_at is null then
            return absensi_tkh.fail(409,'Pilihan shift kedaluwarsa. Scan ulang.');
          end if;
        elsif attendance_row.in_at is null then
          if prior_row.in_at is not null and prior_row.out_at is null then
            attendance_row := prior_row;
            if moment < prior_row.in_at+interval '3 hour' then next_action := 'early';
            else
              update absensi_tkh.attendance set out_at=moment where person_id=person.id and day=prior_row.day
                returning * into attendance_row;
              next_action := 'out';
            end if;
          elsif late_scan then
            return jsonb_build_object('name',person.name,'division',person.division,'code',absensi_tkh.code(person.id),'photo',person.photo,
              'action','ask-night','shiftDay',work_day);
          elsif prior_out_today then
            attendance_row := prior_row;
            next_action := 'night-complete';
          end if;
        end if;
      elsif payload ? 'shiftChoice' then
        return absensi_tkh.fail(409,'Pilihan shift malam hanya untuk divisi Keamanan. Muat ulang halaman lalu scan lagi.');
      end if;
      if next_action is null then
        if attendance_row.in_at is null then
          insert into absensi_tkh.attendance(person_id,day,in_at,night_shift)
            values(person.id,work_day,moment,coalesce(shift_choice='night',false)) returning * into attendance_row;
          next_action := 'in';
        elsif attendance_row.out_at is not null then next_action := 'complete';
        elsif moment < attendance_row.in_at + interval '3 hour' then next_action := 'early';
        else
          update absensi_tkh.attendance set out_at=moment where person_id=person.id and day=work_day
            returning * into attendance_row;
          next_action := 'out';
        end if;
      end if;
      if next_action in ('in','out') and device_arg ~ '^[a-f0-9]{32}$' then
        device_key_arg := encode(extensions.digest('device:'||device_arg,'sha256'),'hex');
        select encode(extensions.hmac(round(lat_arg::numeric,6)::text||','||round(lng_arg::numeric,6)::text,secret,'sha256'),'hex')
          into gps_key_arg from absensi_tkh.scan_secret where slot;
        insert into absensi_tkh.scan_devices(device_key,owner_id,number)
          select device_key_arg,person.id,coalesce(max(number),0)+1 from absensi_tkh.scan_devices where owner_id=person.id
          on conflict(device_key) do nothing;
        insert into absensi_tkh.attendance_scans values(person.id,attendance_row.day,next_action,device_key_arg,gps_key_arg)
          on conflict(person_id,day,phase) do nothing;
      end if;
      return jsonb_build_object('name',person.name,'division',person.division,'code',absensi_tkh.code(person.id),'photo',person.photo,
        'day',attendance_row.day,'action',next_action,'shiftDay',work_day,'nightShift',attendance_row.night_shift,
        'inAt',absensi_tkh.millis(attendance_row.in_at),
        'outAt',absensi_tkh.millis(attendance_row.out_at),'complete',attendance_row.out_at is not null,
        'earliest',absensi_tkh.millis(attendance_row.in_at+interval '3 hour'));
    end if;
  elsif actor_id is null or not exists(select 1 from absensi_tkh.admins where user_id=actor_id) then
    return absensi_tkh.fail(401,'Masuk sebagai admin Absensi TK Harian.');
  end if;

  if operation='register' then
    if coalesce(length(person_name),0) not between 1 and 100 or
      not coalesce(division_arg=any(divisions),false) then
      return absensi_tkh.fail(400,'Isi nama dan pilih divisi.');
    end if;
    if coalesce(length(photo_arg),0) not between 30 and 540023 or
      photo_arg !~ '^data:image/jpeg;base64,/9j/[A-Za-z0-9+/]+={0,2}$' then
      return absensi_tkh.fail(400,'Foto tidak valid. Ambil ulang dari HP.');
    end if;
    if not absensi_tkh.take_limit('registration',250,interval '1 hour',moment) then
      return absensi_tkh.fail(429,'Batas pendaftaran sementara tercapai. Coba lagi nanti.');
    end if;
    select id into person_id_arg from absensi_tkh.people
      where lower(name)=lower(person_name) and division=division_arg and photo=photo_arg and status='pending'
      order by id limit 1;
    if person_id_arg is null then
      insert into absensi_tkh.people(name,division,photo) values(person_name,division_arg,photo_arg)
        returning id into person_id_arg;
    end if;
    return jsonb_build_object('id',person_id_arg,'registration',replace(absensi_tkh.code(person_id_arg),'VIG-','DFT-'),'status','pending');
  end if;

  if operation='state' then
    anchor := date_trunc('month',work_day)::date;
    from_day := case when extract(day from work_day)<=15 then anchor else anchor+15 end;
    to_day := case when from_day=anchor then anchor+14 else (anchor+interval '1 month')::date-1 end;
    select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'division',division,'bank',bank,'status',status,
      'note',note,'registered_at',absensi_tkh.millis(registered_at),'code',absensi_tkh.code(id)) order by id desc),'[]'::jsonb) into rows_result from absensi_tkh.people;
    select * into office_row from absensi_tkh.office where slot;
    return jsonb_build_object('people',rows_result,'today',work_day,'divisions',divisions,
      'office',case when office_row.slot is not null then to_jsonb(office_row)-'slot' else null end,
      'period',jsonb_build_object('from',from_day,'to',to_day));
  elsif operation='office' then
    lat_arg := (payload->>'lat')::double precision;
    lng_arg := (payload->>'lng')::double precision;
    radius_arg := (payload->>'radius')::double precision;
    if lat_arg is null or lng_arg is null or radius_arg is null or lat_arg not between -90 and 90 or
      lng_arg not between -180 and 180 or radius_arg not between 10 and 2000 then
      return absensi_tkh.fail(400,'Pilih titik peta dan radius 10–2.000 meter.');
    end if;
    insert into absensi_tkh.office values(true,lat_arg,lng_arg,radius_arg)
      on conflict(slot) do update set lat=excluded.lat,lng=excluded.lng,radius=excluded.radius
      returning * into office_row;
    return jsonb_build_object('ok',true,'office',to_jsonb(office_row)-'slot');
  elsif operation='report' then
    from_day := (payload->>'from')::date;
    to_day := (payload->>'to')::date;
    if from_day is null or to_day is null or to_day-from_day not between 0 and 92 then
      return absensi_tkh.fail(400,'Gunakan rentang tanggal maksimal 93 hari.');
    end if;
    select coalesce(jsonb_agg(to_jsonb(report_rows)),'[]'::jsonb) into rows_result from (
      select a.day,p.id,p.name,p.division,absensi_tkh.code(p.id) as code,
        absensi_tkh.millis(a.in_at) as "inAt",absensi_tkh.millis(a.out_at) as "outAt",a.out_at is not null as complete,
        exists(select 1 from absensi_tkh.corrections c where c.person_id=p.id and c.day=a.day) as corrected,
        coalesce((select jsonb_object_agg(s.phase,jsonb_build_object('owner',owner.name,'number',d.number,
          'sameGps',exists(select 1 from absensi_tkh.attendance_scans other_scan where other_scan.day=s.day
            and other_scan.gps_key=s.gps_key and other_scan.device_key<>s.device_key)))
          from absensi_tkh.attendance_scans s join absensi_tkh.scan_devices d on d.device_key=s.device_key
          join absensi_tkh.people owner on owner.id=d.owner_id where s.person_id=p.id and s.day=a.day),'{}'::jsonb) as activity
      from absensi_tkh.attendance a join absensi_tkh.people p on p.id=a.person_id
      where a.day between from_day and to_day order by a.day desc,p.name,p.id limit 20001
    ) report_rows;
    if jsonb_array_length(rows_result)>20000 then return absensi_tkh.fail(422,'Pilih rentang yang lebih pendek.'); end if;
    return jsonb_build_object('rows',rows_result,'today',work_day);
  end if;

  person_id_arg := (payload->>'id')::bigint;
  select * into person from absensi_tkh.people where id=person_id_arg for update;
  if person.id is null then return absensi_tkh.fail(404,'Karyawan tidak ditemukan.'); end if;
  if operation='photo' then return jsonb_build_object('photo',person.photo); end if;
  if operation='nametag' then
    if person.status<>'active' then return absensi_tkh.fail(409,'Name tag hanya tersedia untuk karyawan aktif.'); end if;
    return jsonb_build_object('code',absensi_tkh.code(person.id),'name',person.name,'division',person.division,'card',person.card);
  elsif operation='deactivate' then
    if person.status='inactive' then return absensi_tkh.fail(409,'Karyawan sudah diarsipkan.'); end if;
    update absensi_tkh.people set status='inactive',card=null,pin_hash=null where id=person.id;
    return jsonb_build_object('ok',true);
  elsif operation='rotate' then
    if person.status<>'active' then return absensi_tkh.fail(409,'Aktifkan karyawan dahulu.'); end if;
    update absensi_tkh.people set card=absensi_tkh.card(),pin_hash=null
      where id=person.id;
    return jsonb_build_object('ok',true);
  elsif operation='person_edit' then
    if mode_arg is null or mode_arg not in ('save','approve','return') or
      coalesce(length(person_name),0) not between 1 and 100 or not coalesce(division_arg=any(divisions),false) then
      return absensi_tkh.fail(400,'Isi nama dan pilih divisi.');
    end if;
    if (mode_arg='approve' or person.status='active' or bank_arg<>'') and bank_arg !~ '^\d{5,30}$' then
      return absensi_tkh.fail(400,'Isi rekening dengan 5–30 angka.');
    end if;
    if mode_arg='return' and (person.status not in ('pending','returned') or note_arg='') then
      return absensi_tkh.fail(409,'Pendaftaran yang dikembalikan harus disertai catatan.');
    end if;
    if mode_arg='approve' and person.status='active' then return absensi_tkh.fail(409,'Pendaftaran sudah disetujui.'); end if;
    if mode_arg<>'return' and payload->'reviewed' is distinct from 'true'::jsonb then
      select trim(concat_ws(' ',
        case when bool_or(lower(trim(p.name))=lower(person_name)) then 'Nama lengkap sama.' end,
        case when bool_or(regexp_replace(trim(p.bank),'[ -]','','g')=nullif(bank_arg,'')) then 'Nomor rekening sama.' end))
      into duplicate_warning from absensi_tkh.people p where p.id<>person.id;
      if duplicate_warning<>'' then
        return absensi_tkh.fail(409,duplicate_warning||' Periksa data karyawan, lalu tandai sudah diperiksa jika tetap ingin menyimpan.');
      end if;
    end if;
    if mode_arg='approve' then
      update absensi_tkh.people set name=person_name,division=division_arg,bank=bank_arg,note=note_arg,status='active',
        card=absensi_tkh.card(),pin_hash=null where id=person.id;
    else
      update absensi_tkh.people set name=person_name,division=division_arg,bank=bank_arg,note=note_arg,
        status=case when mode_arg='return' then 'returned' else person.status end where id=person.id;
    end if;
    return jsonb_build_object('ok',true);
  elsif operation='correction' then
    from_day := (payload->>'day')::date;
    if from_day is null or coalesce(payload->>'time','') !~ '^([01]\d|2[0-3]):[0-5]\d$' or
      coalesce(length(trim(payload->>'reason')),0) not between 1 and 300 then
      return absensi_tkh.fail(400,'Isi tanggal, jam keluar, dan alasan koreksi.');
    end if;
    to_day := coalesce((payload->>'outDay')::date,from_day);
    if to_day not in (from_day,from_day+1) then
      return absensi_tkh.fail(400,'Tanggal keluar harus sama atau satu hari setelah masuk.');
    end if;
    checkout_at := (to_day::text||'T'||(payload->>'time')||':00+07:00')::timestamptz;
    select * into attendance_row from absensi_tkh.attendance where person_id=person.id and day=from_day for update;
    if attendance_row.in_at is null or attendance_row.out_at is not null then
      return absensi_tkh.fail(409,'Koreksi hanya untuk hari yang belum lengkap.');
    end if;
    if checkout_at < attendance_row.in_at+interval '3 hour' or checkout_at>moment then
      return absensi_tkh.fail(400,'Jam keluar harus minimal tiga jam setelah masuk dan tidak boleh di masa depan.');
    end if;
    if exists(select 1 from absensi_tkh.attendance where person_id=person.id and day=from_day+1 and in_at<checkout_at) then
      return absensi_tkh.fail(409,'Jam keluar melewati jam masuk shift berikutnya.');
    end if;
    update absensi_tkh.attendance set out_at=checkout_at where person_id=person.id and day=from_day;
    insert into absensi_tkh.corrections(person_id,day,previous_out,new_out,reason,actor)
      values(person.id,from_day,attendance_row.out_at,checkout_at,trim(payload->>'reason'),actor_id);
    return jsonb_build_object('ok',true);
  end if;
  return absensi_tkh.fail(404,'Tindakan tidak ditemukan.');
exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow or numeric_value_out_of_range then
  return absensi_tkh.fail(400,'Format data tidak valid.');
end;
$$;

revoke all on all functions in schema absensi_tkh from public, anon, authenticated;
revoke all on function public.absensi_tkh_v1(text,jsonb) from public, anon, authenticated;
grant execute on function public.absensi_tkh_v1(text,jsonb) to anon, authenticated;
notify pgrst, 'reload schema';
commit;
