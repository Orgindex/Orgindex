'use strict';
const fs=require('node:fs'), crypto=require('node:crypto');
const OFFSET=5_000_000_000, MAX=1_500_000, HEADER=40;
const magic=Buffer.from('OI01');
function build(ids, validId) {
 if(!Array.isArray(ids)||ids.length===0||ids.length>MAX)throw Error('invalid membership count');
 const sorted=[...ids].sort(), packed=Buffer.alloc(HEADER+4*ids.length);
 magic.copy(packed); packed.writeUInt32BE(sorted.length,4);
 for(let i=0;i<sorted.length;i++){
  if(!validId(sorted[i])||sorted[i]===sorted[i-1])throw Error('invalid or duplicate membership');
  packed.writeUInt32BE(Number(sorted[i])-OFFSET,HEADER+i*4);
 }
 crypto.createHash('sha256').update(packed.subarray(HEADER)).digest().copy(packed,8);
 return packed;
}
function decode(packed){
 if(!Buffer.isBuffer(packed)||packed.length<HEADER||!packed.subarray(0,4).equals(magic))throw Error('invalid membership version');
 const size=packed.readUInt32BE(4);
 if(!size||size>MAX||packed.length!==HEADER+4*size)throw Error('invalid membership size');
 if(!crypto.timingSafeEqual(packed.subarray(8,40),crypto.createHash('sha256').update(packed.subarray(HEADER)).digest()))throw Error('invalid membership checksum');
 let previous=-1;
 for(let i=0;i<size;i++){const value=packed.readUInt32BE(HEADER+i*4);if(value<=previous||value>=1_000_000_000)throw Error('invalid membership order');previous=value;}
 return function has(id){
  if(typeof id!=='string'||!/^5\d{9}$/.test(id))return false;
  const n=Number(id)-OFFSET;
  let lo=0,hi=size;
  while(lo<hi){const mid=(lo+hi)>>>1;const v=packed.readUInt32BE(HEADER+mid*4);if(v<n)lo=mid+1;else hi=mid;}
  return lo<size&&packed.readUInt32BE(HEADER+lo*4)===n;
 };
}
function reader(filename){let checked=false, has=null;return id=>{
 if(!checked){checked=true;try{has=decode(fs.readFileSync(filename));}catch(e){return null;}}
 return has?has(id):null;
};}
function writeMembership(ids,validId,filename){
 const packed=build(ids,validId);
 const temp=filename+'.'+process.pid+'.'+crypto.randomBytes(8).toString('hex')+'.tmp';
 try{fs.writeFileSync(temp,packed,{flag:'wx'});fs.renameSync(temp,filename);}
 catch(e){if(fs.existsSync(temp))fs.unlinkSync(temp);throw e;}
 return {profiles:ids.length,bytes:packed.length};
}
module.exports={build,decode,reader,writeMembership};
