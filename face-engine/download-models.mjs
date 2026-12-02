import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const directory=resolve(process.argv[2]??'data/face-models');
const zoo='https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models';
const modelFiles=[
  ['yunet.onnx',zoo+'/face_detection_yunet/face_detection_yunet_2023mar.onnx',
    'sha256','8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'],
  ['sface.onnx',zoo+'/face_recognition_sface/face_recognition_sface_2021dec.onnx',
    'sha256','0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'],
  ['anti-spoof-mn3.onnx','https://storage.openvinotoolkit.org/repositories/open_model_zoo/public/2022.1/anti-spoof-mn3/anti-spoof-mn3.onnx',
    'sha384','6de4534964b723397b3e8c995cadcf43bc007cc2f9930b95ae25f76adccece5d1d4d058d0b15117b9e4a9f758424f92a']
];
await mkdir(directory,{recursive:true});
await Promise.all(modelFiles.map(async ([filename,url,algorithm,expected])=>{
  const response=await fetch(url,{signal:AbortSignal.timeout(120_000)});
  if (!response.ok) throw Error(`Model ${filename} tidak dapat diunduh (${response.status}).`);
  const bytes=Buffer.from(await response.arrayBuffer());
  if (createHash(algorithm).update(bytes).digest('hex')!==expected) throw Error(`Checksum model ${filename} berbeda.`);
  await writeFile(resolve(directory,filename),bytes);
  console.log(`Model ${filename} terverifikasi.`);
}));
