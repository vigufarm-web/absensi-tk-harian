function element(tag,text) {
  const node=document.createElement(tag);
  if (text) node.textContent=text;
  return node;
}

const descriptions={
  center:'Lihat lurus ke kamera.',
  left:'Putar kepala sedikit ke kiri Anda.',
  right:'Putar kepala sedikit ke kanan Anda.'
};

function pause(ms,signal) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{
      signal.removeEventListener('abort',cancel);
      resolve();
    },ms);
    const cancel=()=>{
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort',cancel,{once:true});
  });
}

export function faceQueueMessage(ticket) {
  if (ticket.state==='retry') return 'Pemroses masih sibuk. Tunggu, scan Anda sedang diproses.';
  if (ticket.serverBusy) return 'Menunggu pemroses wajah siap. Kamera terbuka saat giliran tiba.';
  return `Menunggu antrean nomor ${ticket.position}. Kamera terbuka saat giliran tiba.`;
}

export async function queuedCapture({host,signal,join,poll,cancel,finish,status,capture=captureFace,wait=pause}) {
  let ticket,finished=false;
  try {
    ticket=await join();
    while (ticket.state==='waiting') {
      signal.throwIfAborted();
      status(faceQueueMessage(ticket));
      await wait(ticket.retryAfter+Math.floor(Math.random()*300),signal);
      ticket=await poll(ticket.proof);
    }
    signal.throwIfAborted();
    if (!Array.isArray(ticket.turns) || (ticket.state && ticket.state!=='ready'))
      throw Error('Giliran scan belum tersedia.');
    status('');
    const frames=await capture(host,ticket.turns,signal);
    const retryUntil=Date.now()+30_000;
    do {
      signal.throwIfAborted();
      status('Memproses wajah…');
      const result=await finish(ticket.proof,frames);
      if (result.state!=='retry') {
        finished=true;
        return result;
      }
      status(faceQueueMessage(result));
      await wait(result.retryAfter,signal);
    } while (Date.now()<retryUntil);
    throw Error('Pemroses wajah belum tersedia. Coba scan lagi.');
  } finally {
    if (ticket?.proof && !finished) {
      try {await cancel(ticket.proof);} catch { /* Slot dilepas saat kedaluwarsa. */ }
    }
  }
}

export function faceYaw(points,videoWidth,videoHeight) {
  if (!points) return null;
  const left=(points[33].x+points[133].x)/2;
  const right=(points[263].x+points[362].x)/2;
  const eyes=Math.abs(left-right);
  const cheekWidth=Math.abs(points[454].x-points[234].x);
  const captureWidth=videoWidth*Math.min(1,480/Math.max(videoWidth,videoHeight));
  if (eyes<0.08 || cheekWidth*captureWidth<100 || left<0.12 || right>0.88) return null;
  return (points[1].x-(left+right)/2)/eyes;
}

export function matchesPose(pose,yaw,center) {
  if (!Number.isFinite(yaw)) return false;
  if (pose==='center') return Math.abs(yaw)<=0.18;
  return Number.isFinite(center) && (yaw-center)*(pose==='left'?1:-1)>=0.23;
}

export async function createLandmarker() {
  const root=new URL('../../vendor/mediapipe/',import.meta.url);
  const {FilesetResolver,FaceLandmarker}=await import(new URL('vision.js',root).href);
  const files=await FilesetResolver.forVisionTasks(new URL('wasm',root).href);
  return FaceLandmarker.createFromOptions(files,{
    baseOptions:{modelAssetPath:new URL('face_landmarker.task',root).href,delegate:'CPU'},
    runningMode:'VIDEO',numFaces:2,minFaceDetectionConfidence:0.65,minFacePresenceConfidence:0.65
  });
}

function waitForPose(video,landmarker,pose,center,signal,deadline) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    let queued=0, previous=-1, checked=-Infinity, stableSince=null, previousYaw=null;
    function finish(error,yaw) {
      cancelAnimationFrame(queued);
      signal.removeEventListener('abort',abort);
      if (error) reject(error);
      else resolve(yaw);
    }
    const abort=()=>finish(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    function frame(now) {
      if (now>=deadline) return finish(Error('Waktu scan habis. Coba lagi dengan cahaya yang cukup.'));
      try {
        if (video.readyState>=2 && video.currentTime!==previous && now-checked>=95) {
          previous=video.currentTime;
          checked=now;
          const {faceLandmarks}=landmarker.detectForVideo(video,now);
          const yaw=faceLandmarks.length===1?faceYaw(faceLandmarks[0],video.videoWidth,video.videoHeight):null;
          if (!matchesPose(pose,yaw,center)) stableSince=null;
          else if (stableSince===null || Math.abs(yaw-previousYaw)>0.07) stableSince=now;
          else if (now-stableSince>=320) return finish(null,yaw);
          previousYaw=yaw;
        }
        queued=requestAnimationFrame(frame);
      } catch(error) { finish(error); }
    }
    queued=requestAnimationFrame(frame);
  });
}

async function snap(button,signal) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const cancel=()=>{
      button.removeEventListener('click',click);
      reject(signal.reason);
    };
    const click=()=>{
      signal.removeEventListener('abort',cancel);
      resolve();
    };
    button.addEventListener('click',click,{once:true});
    signal.addEventListener('abort',cancel,{once:true});
  });
}

export async function captureFace(host,turns,signal) {
  signal.throwIfAborted();
  if (!navigator.mediaDevices?.getUserMedia)
    throw Error('Kamera belum tersedia. Buka halaman HTTPS dan izinkan akses kamera.');
  const video=element('video');
  video.className='face-camera';
  video.autoplay=true;
  video.muted=true;
  video.playsInline=true;
  video.setAttribute('aria-label','Pratinjau kamera wajah');
  const instruction=element('p','Membuka kamera…');
  instruction.setAttribute('role','status');
  const progress=element('progress');
  progress.max=5;
  progress.value=0;
  progress.setAttribute('aria-label','Kemajuan scan wajah');
  const button=element('button','Ambil manual');
  button.type='button';
  button.hidden=true;
  const fallback=element('p','Deteksi otomatis belum tersedia di browser ini.');
  fallback.hidden=true;
  host.replaceChildren(video,progress,instruction,fallback,button);
  host.hidden=false;
  let stream,landmarker;
  const stop=()=>{stream?.getTracks().forEach(track=>track.stop());video.srcObject=null;};
  signal.addEventListener('abort',stop,{once:true});
  try {
    stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:'user',width:{ideal:640},height:{ideal:480}}});
    signal.throwIfAborted();
    video.srcObject=stream;
    await video.play();
    instruction.textContent='Menyiapkan deteksi gerak otomatis…';
    try {landmarker=await createLandmarker();}
    catch {fallback.hidden=false;}
    signal.throwIfAborted();
    const canvas=element('canvas');
    const ctx=canvas.getContext('2d');
    const frames=[];
    const deadline=performance.now()+80_000;
    let center=0;
    for (const pose of ['center',turns[0],'center',turns[1],'center']) {
      instruction.textContent=descriptions[pose];
      if (landmarker) {
        const yaw=await waitForPose(video,landmarker,pose,center,signal,deadline);
        if (pose==='center') center=yaw;
      } else {
        button.hidden=false;
        await snap(button,signal);
        button.hidden=true;
      }
      const scale=Math.min(1,480/Math.max(video.videoWidth,video.videoHeight));
      canvas.width=Math.round(video.videoWidth*scale);
      canvas.height=Math.round(video.videoHeight*scale);
      ctx.drawImage(video,0,0,canvas.width,canvas.height);
      frames.push(canvas.toDataURL('image/jpeg',0.73).split(',')[1]);
      progress.value=frames.length;
    }
    return frames;
  } catch (error) {
    if (error.name==='NotAllowedError' || error.name==='NotFoundError')
      throw Error('Kamera belum terbuka. Izinkan akses kamera dan coba lagi.');
    throw error;
  } finally {
    signal.removeEventListener('abort',stop);
    stop();
    landmarker?.close();
    host.replaceChildren();
    host.hidden=true;
  }
}
