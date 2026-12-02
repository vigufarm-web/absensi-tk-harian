import assert from 'node:assert/strict';
import {test} from 'node:test';
import {faceYaw,matchesPose,queuedCapture} from '../public/face-scan.js';

function landmarks(nose,scale=1) {
  const points=[];
  for (const [index,x] of [[1,nose],[33,.33],[133,.43],[263,.67],[362,.57],[234,.25],[454,.75]]) {
    points[index]={x:.5+(x-.5)*scale};
  }
  return points;
}

test('tangkap otomatis menunggu arah yang diminta dan wajah cukup dekat',()=>{
  const yaw=(nose,scale)=>faceYaw(landmarks(nose,scale),640,480);
  const center=yaw(.5);
  assert.equal(center,0);
  assert.equal(matchesPose('center',center),true);
  assert.equal(matchesPose('left',center,center),false);
  const left=yaw(.57);
  const right=yaw(.43);
  assert.equal(matchesPose('left',left,center),true);
  assert.equal(matchesPose('right',right,center),true);
  assert.equal(matchesPose('right',left,center),false);
  assert.equal(matchesPose('center',right,center),false);
  assert.equal(matchesPose('center',yaw(.5,.3)),false);
  assert.equal(matchesPose('left',null,center),false);
});

test('kamera menunggu giliran, dan pemroses sibuk memakai kembali cuplikan yang sama',async()=>{
  const events=[], frames=['satu-sesi'];
  let attempts=0;
  const result=await queuedCapture({
    signal:new AbortController().signal,
    join:async()=>({proof:'ticket',state:'waiting',position:2,retryAfter:1}),
    poll:async proof=>{
      assert.equal(proof,'ticket');
      events.push('giliran');
      return {proof,state:'ready',turns:['left','right']};
    },
    cancel:async()=>assert.fail('Sesi berhasil tidak perlu dibatalkan'),
    capture:async()=>{events.push('kamera');return frames;},
    finish:async (proof,sent)=>{
      assert.equal(proof,'ticket');
      assert.equal(sent,frames);
      return ++attempts===1?{state:'retry',retryAfter:1}:{action:'in'};
    },
    wait:async()=>{events.push('menunggu');},
    status:()=>{}
  });
  assert.deepEqual(events,['menunggu','giliran','kamera','menunggu']);
  assert.equal(result.action,'in');
});
