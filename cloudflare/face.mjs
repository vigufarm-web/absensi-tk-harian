const proofPattern=/^[A-Za-z0-9_-]{32}$/;
const framePattern=/^\/9j\/[A-Za-z0-9+/]+={0,2}$/;
const expired='Sesi wajah sudah tidak berlaku. Mulai scan baru.';
const cameraSlots=2;
const waitLease=35_000;
const captureLease=120_000;
const turnOrder=direction=>direction===0?['left','right']:['right','left'];

export function faceStatus(env) {
  const required=env.FACE_MODE==='required';
  const preferred=env.FACE_MODE==='preferred';
  const wantsEngine=required || preferred || env.FACE_MODE==='enrollment';
  let ready=false;
  if (wantsEngine && typeof env.FACE_ENGINE_TOKEN==='string' && env.FACE_ENGINE_TOKEN.length>=32) {
    try {
      const url=new URL(env.FACE_ENGINE_URL);
      ready=url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash;
    } catch {/* Invalid configuration stays inactive. */}
  }
  return {required,preferred,ready};
}

export function faceService({db,env,now,digest,token,problem,send}) {
  function ensure() {
    if (!faceStatus(env).ready) problem(503,'Pemroses wajah belum dikonfigurasi.');
  }
  async function proofHash(proof) {
    if (typeof proof!=='string' || !proofPattern.test(proof)) problem(409,expired);
    return digest(proof);
  }
  async function issue(purpose,personId=null) {
    ensure();
    const proof=token(), direction=crypto.getRandomValues(new Uint8Array(1))[0]%2;
    const hash=await digest(proof);
    await db.batch([
      db.prepare('DELETE FROM face_challenges WHERE expires<=?').bind(now),
      db.prepare('INSERT INTO face_challenges VALUES(?,?,?,?,?)').bind(hash,purpose,direction,personId,now+120_000)
    ]);
    return {proof};
  }
  async function consume(proof,purpose,personId=null) {
    ensure();
    const hash=await proofHash(proof);
    const challenge=await db.prepare(`DELETE FROM face_challenges WHERE proof_hash=? AND purpose=? AND expires>?
      AND (? IS NULL OR person_id=?) RETURNING direction,person_id`).bind(hash,purpose,now,personId,personId).first();
    if (!challenge) problem(409,expired);
    return challenge;
  }
  async function engine(path,data) {
    ensure();
    let response, payload;
    try {
      response=await send(env.FACE_ENGINE_URL.replace(/\/$/,'')+path,{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(path==='/ready'?1800:12_000),
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+env.FACE_ENGINE_TOKEN},
        body:JSON.stringify(data)
      });
      payload=await response.json();
    } catch { problem(503,'Pemroses wajah belum bisa dijangkau. Coba lagi.'); }
    if (response.status===422 && typeof payload?.error==='string') problem(422,payload.error.slice(0,180));
    if (!response.ok || !payload) problem(503,'Pemroses wajah belum siap. Coba lagi.');
    return payload;
  }
  async function queueStatus(proof,purpose,personId=null) {
    ensure();
    const hash=await proofHash(proof);
    const lookup=()=>db.prepare(`SELECT id,direction,state FROM face_queue
      WHERE proof_hash=? AND purpose=? AND person_id IS ? AND expires>?`).bind(hash,purpose,personId,now).first();
    const row=await lookup();
    if (!row || row.state==='processing') problem(409,expired);
    const ready=item=>({proof,state:'ready',turns:turnOrder(item.direction)});
    if (row.state==='capture') return ready(row);

    await db.prepare("UPDATE face_queue SET expires=? WHERE id=? AND state='waiting' AND expires>?")
      .bind(now+waitLease,row.id,now).run();
    const {ahead,waiting}=await db.prepare(`SELECT COUNT(*) AS ahead, COUNT(*) FILTER(WHERE state='waiting') AS waiting
      FROM face_queue WHERE expires>? AND (state<>'waiting' OR id<?)`)
      .bind(now,row.id).first();
    let serverBusy=false;
    if (ahead<cameraSlots) {
      try {serverBusy=(await engine('/ready',{})).ready!==true;}
      catch (error) {
        if (error.status!==503) throw error;
        serverBusy=true;
      }
      if (!serverBusy) {
        const granted=await db.prepare(`UPDATE face_queue SET state='capture',expires=?
          WHERE id=? AND proof_hash=? AND state='waiting' AND expires>?
          AND (SELECT COUNT(*) FROM face_queue WHERE expires>? AND (state<>'waiting' OR id<?))<?
          RETURNING direction`).bind(now+captureLease,row.id,hash,now,now,row.id,cameraSlots).first();
        if (granted) return ready(granted);
        const latest=await lookup();
        if (latest?.state==='capture') return ready(latest);
        if (!latest || latest.state!=='waiting') problem(409,expired);
      }
    }
    return {proof,state:'waiting',position:waiting+1,serverBusy,retryAfter:waiting<4?2000:waiting<15?4500:8000};
  }
  async function joinQueue(purpose,personId=null) {
    ensure();
    const proof=token(), direction=crypto.getRandomValues(new Uint8Array(1))[0]%2;
    await db.batch([
      db.prepare('DELETE FROM face_queue WHERE expires<=?').bind(now),
      db.prepare("INSERT INTO face_queue(proof_hash,purpose,person_id,direction,state,expires) VALUES(?,?,?,?,'waiting',?)")
        .bind(await digest(proof),purpose,personId,direction,now+waitLease)
    ]);
    return queueStatus(proof,purpose,personId);
  }
  async function cancelQueue(proof,purpose,personId=null) {
    const hash=await proofHash(proof);
    await db.prepare("DELETE FROM face_queue WHERE proof_hash=? AND purpose=? AND person_id IS ? AND state<>'processing'")
      .bind(hash,purpose,personId).run();
    return {ok:true};
  }
  async function verify(input,purpose,personId=null) {
    const {proof,frames}=input;
    if (!Array.isArray(frames) || frames.length!==5 || frames.some(frame=>
      typeof frame!=='string' || frame.length>80_000 || frame.length%4!==0 || !framePattern.test(frame)))
      problem(400,'Scan wajah belum lengkap. Ulangi dari kamera.');
    const hash=await proofHash(proof);
    const challenge=await db.prepare(`UPDATE face_queue SET state='processing',expires=?
      WHERE proof_hash=? AND purpose=? AND person_id IS ? AND state='capture' AND expires>?
      RETURNING id,direction,expires`).bind(now+30_000,hash,purpose,personId,now).first();
    if (!challenge) problem(409,expired);
    try {
      const result=await engine(purpose==='enroll'?'/enroll':'/match',{turns:turnOrder(challenge.direction),frames,personId});
      await db.prepare("DELETE FROM face_queue WHERE id=? AND proof_hash=? AND state='processing' AND expires=?")
        .bind(challenge.id,hash,challenge.expires).run();
      return result;
    } catch(error) {
      if (error.status===503) {
        await db.prepare("UPDATE face_queue SET state='capture',expires=? WHERE id=? AND proof_hash=? AND state='processing' AND expires=?")
          .bind(now+captureLease,challenge.id,hash,challenge.expires).run();
        return {state:'retry',retryAfter:1800};
      }
      await db.prepare("DELETE FROM face_queue WHERE id=? AND proof_hash=? AND state='processing' AND expires=?")
        .bind(challenge.id,hash,challenge.expires).run();
      throw error;
    }
  }
  return {issue,consume,joinQueue,queueStatus,cancelQueue,verify,remove:personId=>engine('/remove',{personId})};
}
