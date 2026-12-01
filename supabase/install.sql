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
create index if not exists attendance_day on absensi_tkh.attendance(day);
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

create or replace function absensi_tkh.pin()
returns text language sql volatile set search_path='' as
$$ select lpad((('x' || encode(extensions.gen_random_bytes(4),'hex'))::bit(32)::bigint % 1000000)::text,6,'0') $$;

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
  from_day date; to_day date; anchor date;
  report_month text := payload->>'month';
  report_part text := payload->>'part';
  duplicate_warning text;
  divisions text[] := array['Pisang','Padi','Infra','GIS','Kantor & Gudang','Keamanan','Lainnya'];
  person absensi_tkh.people%rowtype;
  attendance_row absensi_tkh.attendance%rowtype;
  office_row absensi_tkh.office%rowtype;
  person_id_arg bigint;
  person_name text := trim(payload->>'name');
  division_arg text := payload->>'division';
  bank_arg text := regexp_replace(coalesce(payload->>'bank',''),'[ -]','','g');
  note_arg text := left(trim(coalesce(payload->>'note','')),300);
  photo_arg text := payload->>'photo';
  card_arg text := payload->>'card';
  mode_arg text := payload->>'mode';
  pin_arg text;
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
      pin_arg := payload->>'pin';
      if pin_arg is null or pin_arg !~ '^\d{6}$' then return absensi_tkh.fail(400,'Masukkan PIN enam angka.'); end if;
      if not absensi_tkh.take_limit('pin:'||person.id,8,interval '5 min',moment) then
        return absensi_tkh.fail(429,'Terlalu banyak percobaan PIN. Coba lagi nanti.');
      end if;
      if extensions.crypt(pin_arg,person.pin_hash) is distinct from person.pin_hash then
        return absensi_tkh.fail(403,'PIN Cek Absen tidak cocok.');
      end if;
      delete from absensi_tkh.limits where key='pin:'||person.id;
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
        return absensi_tkh.fail(422,'Posisi GPS belum siap. Coba cari posisi lagi.');
      end if;
      distance := 12742017.6 * asin(sqrt(least(1,
        sin(radians(lat_arg-office_row.lat)/2)^2 + cos(radians(office_row.lat))*cos(radians(lat_arg))*
        sin(radians(lng_arg-office_row.lng)/2)^2)));
      if distance > office_row.radius then return absensi_tkh.fail(422,'Anda berada di luar area absensi.'); end if;
      if accuracy_arg > 35 or distance + accuracy_arg > office_row.radius then
        return absensi_tkh.fail(422,'GPS kurang akurat atau dekat batas. Coba dari area lebih terbuka.');
      end if;
      select * into attendance_row from absensi_tkh.attendance
        where person_id=person.id and day=work_day;
      if attendance_row.in_at is null then
        insert into absensi_tkh.attendance(person_id,day,in_at) values(person.id,work_day,moment)
          returning * into attendance_row;
        next_action := 'in';
      elsif attendance_row.out_at is not null then next_action := 'complete';
      elsif moment < attendance_row.in_at + interval '3 hour' then next_action := 'early';
      else
        update absensi_tkh.attendance set out_at=moment where person_id=person.id and day=work_day
          returning * into attendance_row;
        next_action := 'out';
      end if;
      return jsonb_build_object('name',person.name,'division',person.division,'code',absensi_tkh.code(person.id),
        'day',work_day,'action',next_action,'inAt',absensi_tkh.millis(attendance_row.in_at),
        'outAt',absensi_tkh.millis(attendance_row.out_at),'earliest',absensi_tkh.millis(attendance_row.in_at+interval '3 hour'));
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

  if operation in ('state','check') then
    anchor := date_trunc('month',work_day)::date;
    if operation='check' and (payload ? 'month' or payload ? 'part') then
      if report_month is null or report_month !~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' or
        report_part is null or report_part not in ('full','first','second') then
        return absensi_tkh.fail(400,'Pilih bulan, tahun, dan periode yang valid.');
      end if;
      anchor := (report_month||'-01')::date;
      from_day := case when report_part='second' then anchor+15 else anchor end;
      to_day := case when report_part='first' then anchor+14 else (anchor+interval '1 month')::date-1 end;
    elsif operation='check' and payload->'monthly'='true'::jsonb then
      if payload->'previous'='true'::jsonb then anchor := (anchor-interval '1 month')::date; end if;
      from_day := anchor;
      to_day := (anchor+interval '1 month')::date-1;
    else
      if operation='check' and payload->'previous'='true'::jsonb then
        work_day := case when extract(day from work_day)>15 then anchor else anchor-1 end;
        anchor := date_trunc('month',work_day)::date;
      end if;
      from_day := case when extract(day from work_day)<=15 then anchor else anchor+15 end;
      to_day := case when from_day=anchor then anchor+14 else (anchor+interval '1 month')::date-1 end;
    end if;
  end if;

  if operation='check' then
    select coalesce(jsonb_agg(jsonb_build_object('day',day,'inAt',absensi_tkh.millis(in_at),
      'outAt',absensi_tkh.millis(out_at),'complete',out_at is not null) order by day),'[]'::jsonb),
      count(*) filter(where out_at is not null),count(*) filter(where out_at is null)
      into rows_result,person_id_arg,radius_arg
      from absensi_tkh.attendance where person_id=person.id and day between from_day and to_day;
    return jsonb_build_object('name',person.name,'division',person.division,'code',absensi_tkh.code(person.id),
      'from',from_day,'to',to_day,'days',person_id_arg,'incomplete',radius_arg,'rows',rows_result,'photo',person.photo);
  end if;

  if operation='state' then
    select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'division',division,'bank',bank,'status',status,
      'note',note,'code',absensi_tkh.code(id)) order by id desc),'[]'::jsonb) into rows_result from absensi_tkh.people;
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
        exists(select 1 from absensi_tkh.corrections c where c.person_id=p.id and c.day=a.day) as corrected
      from absensi_tkh.attendance a join absensi_tkh.people p on p.id=a.person_id
      where a.day between from_day and to_day order by a.day desc,p.name,p.id limit 20001
    ) report_rows;
    if jsonb_array_length(rows_result)>20000 then return absensi_tkh.fail(422,'Pilih rentang yang lebih pendek.'); end if;
    return jsonb_build_object('rows',rows_result);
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
    pin_arg := absensi_tkh.pin();
    update absensi_tkh.people set card=absensi_tkh.card(),pin_hash=extensions.crypt(pin_arg,extensions.gen_salt('bf',8))
      where id=person.id;
    delete from absensi_tkh.limits where key='pin:'||person.id;
    return jsonb_build_object('pin',pin_arg);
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
      pin_arg := absensi_tkh.pin();
      update absensi_tkh.people set name=person_name,division=division_arg,bank=bank_arg,note=note_arg,status='active',
        card=absensi_tkh.card(),pin_hash=extensions.crypt(pin_arg,extensions.gen_salt('bf',8)) where id=person.id;
    else
      update absensi_tkh.people set name=person_name,division=division_arg,bank=bank_arg,note=note_arg,
        status=case when mode_arg='return' then 'returned' else person.status end where id=person.id;
    end if;
    return jsonb_build_object('ok',true,'pin',pin_arg);
  elsif operation='correction' then
    from_day := (payload->>'day')::date;
    if from_day is null or coalesce(payload->>'time','') !~ '^([01]\d|2[0-3]):[0-5]\d$' or
      coalesce(length(trim(payload->>'reason')),0) not between 1 and 300 then
      return absensi_tkh.fail(400,'Isi tanggal, jam keluar, dan alasan koreksi.');
    end if;
    checkout_at := (from_day::text||'T'||(payload->>'time')||':00+07:00')::timestamptz;
    select * into attendance_row from absensi_tkh.attendance where person_id=person.id and day=from_day for update;
    if attendance_row.in_at is null or attendance_row.out_at is not null then
      return absensi_tkh.fail(409,'Koreksi hanya untuk hari yang belum lengkap.');
    end if;
    if checkout_at < attendance_row.in_at+interval '3 hour' or checkout_at>moment then
      return absensi_tkh.fail(400,'Jam keluar harus minimal tiga jam setelah masuk dan tidak boleh di masa depan.');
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
