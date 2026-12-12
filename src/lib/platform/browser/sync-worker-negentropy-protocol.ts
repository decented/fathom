import { captureWorkerScope,type WorkerScope } from './sync-worker-scope';
import { captureNegentropyScope,NEG_FRAME_BYTES,NEG_MAX_TURNS,NEG_TOTAL_BYTES } from './finite-negentropy-parser';
import { isIdentityWrapScope, type NegentropyQueryScope } from './finite-negentropy-types';
import type { FiniteFactScope, IdentityWrapScope } from '../../core/sync/finite-receive-types';
import type { BoundNegentropySummary } from './finite-negentropy-binding';
import type { WorkerAuthReply } from './sync-worker-protocol';
export type NegentropyWireReply={kind:'continue';frame:string}|{kind:'finished'|'bounded'|'invalid'|'unavailable'};
export type HostNegentropyMessage=
 |{type:'neg-start';scope:WorkerScope;request:string;endpoint:string;filter:FiniteFactScope['filter'];initial:string}
 /** Spec 05 §6 identity inbox: a windowless comparison of the identity's gift wraps (`kinds:[1059]`, `#p:[identity]`) on the unauthenticated identity connection.
  * It reuses neg-exchange/-reply/-result/-settled and `cancel`; the Worker never asks the page to authenticate it. */
 |{type:'identity-neg-start';scope:WorkerScope;request:string;endpoint:string;filter:IdentityWrapScope['filter'];initial:string}
 |{type:'neg-reply';scope:WorkerScope;request:string;sequence:number;reply:NegentropyWireReply}
 |{type:'neg-auth-result';scope:WorkerScope;request:string;authId:string;result:WorkerAuthReply};
export type WorkerNegentropyMessage=
 |{type:'neg-exchange';scope:WorkerScope;request:string;sequence:number;frame:string}
 |{type:'neg-authenticate';scope:WorkerScope;request:string;authId:string;endpoint:string;challenge:string}
 |{type:'neg-result';scope:WorkerScope;request:string;result:BoundNegentropySummary}
 |{type:'neg-settled';scope:WorkerScope;request:string}
 |{type:'neg-retirement-failed';scope:WorkerScope;request:string};
const object=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);
const keys=(value:Record<string,unknown>,expected:readonly string[]):boolean=>Object.keys(value).length===expected.length&&expected.every(key=>Object.hasOwn(value,key));
const request=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=64&&/^[a-zA-Z0-9-]+$/.test(value);
const sequence=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=1&&value<=NEG_MAX_TURNS;
const bounded=(value:unknown,max:number):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=max;
/** Immutable IPC text, always lower-case V1; the network parser separately accepts peer upper-case hex. */
export function validNegentropyHex(value:unknown):value is string {return typeof value==='string'&&value.length>=2&&value.length<=NEG_FRAME_BYTES*2&&value.length%2===0&&value.startsWith('61')&&!/[^0-9a-f]/.test(value);}
export function decodeNegentropyHex(value:unknown):Uint8Array|null {
  if(!validNegentropyHex(value))return null;
  const frame=new Uint8Array(value.length/2);for(let i=0;i<frame.length;i++)frame[i]=Number.parseInt(value.slice(i*2,i*2+2),16);return frame;
}
export function captureNegentropyWireReply(value:unknown):NegentropyWireReply|null {
  try{
    if(!object(value))return null;const kind=value.kind;
    if(kind==='continue'){if(!keys(value,['kind','frame']))return null;const frame=value.frame;return validNegentropyHex(frame)?Object.freeze({kind,frame}):null;}
    return keys(value,['kind'])&&(kind==='finished'||kind==='bounded'||kind==='invalid'||kind==='unavailable')?Object.freeze({kind}):null;
  }catch{return null;}
}
export function captureNegentropySummary(value:unknown):BoundNegentropySummary|null {
  try{
    if(!object(value)||!keys(value,['stop','sentFrames','receivedFrames','binaryBytes']))return null;
    const sentFrames=value.sentFrames,receivedFrames=value.receivedFrames,binaryBytes=value.binaryBytes,raw=value.stop;
    if(!bounded(sentFrames,NEG_MAX_TURNS+1)||!bounded(receivedFrames,NEG_MAX_TURNS)||!bounded(binaryBytes,NEG_TOTAL_BYTES)||binaryBytes<sentFrames+receivedFrames||!object(raw))return null;
    const kind=raw.kind;let stop:BoundNegentropySummary['stop'];
    if(kind==='finished'){const agreement=raw.agreement;if(!keys(raw,['kind','agreement'])||agreement!=='peer-reported')return null;stop={kind,agreement};}
    else if(kind==='bounded'){const reason=raw.reason;if(!keys(raw,['kind','reason'])||!['frame-limit','byte-limit','turn-limit','control-limit','local-budget'].includes(reason as string))return null;stop={kind,reason}as BoundNegentropySummary['stop'];}
    else if(kind==='refused'){const reason=raw.reason;if(!keys(raw,['kind','reason'])||!['blocked','closed','auth-required','restricted','rate-limited','other'].includes(reason as string))return null;stop={kind,reason}as BoundNegentropySummary['stop'];}
    else if(kind==='error'){const code=raw.code;if(!keys(raw,['kind','code'])||!['timeout','connection','protocol','local-exchange'].includes(code as string))return null;stop={kind,code}as BoundNegentropySummary['stop'];}
    else if(kind==='unavailable'){const reason=raw.reason;if(!keys(raw,['kind','reason'])||!['cancelled','closed','busy','stale-scope','auth-unavailable'].includes(reason as string))return null;stop={kind,reason}as BoundNegentropySummary['stop'];}
    else return null;
    return Object.freeze({stop:Object.freeze(stop),sentFrames,receivedFrames,binaryBytes});
  }catch{return null;}
}
function captureAuth(value:unknown):WorkerAuthReply|null {
  if(!object(value))return null;const kind=value.kind;if(kind==='unavailable'&&keys(value,['kind']))return Object.freeze({kind});
  if(kind!=='signed'||!keys(value,['kind','eventId','eventWire']))return null;
  const eventId=value.eventId,eventWire=value.eventWire;return typeof eventId==='string'&&/^[0-9a-f]{64}$/.test(eventId)&&typeof eventWire==='string'&&eventWire.length>0&&eventWire.length<=16384&&new TextEncoder().encode(eventWire).byteLength<=16384?Object.freeze({kind,eventId,eventWire}):null;
}
export function captureHostNegentropyMessage(value:unknown):HostNegentropyMessage|null {
  try{
    if(!object(value))return null;const type=value.type;if(type!=='neg-start'&&type!=='identity-neg-start'&&type!=='neg-reply'&&type!=='neg-auth-result')return null;
    const scope=captureWorkerScope(value.scope),id=value.request;if(!scope||!request(id))return null;
    if(type==='neg-start'||type==='identity-neg-start'){
      if(!keys(value,['type','scope','request','endpoint','filter','initial']))return null;
      const endpoint=value.endpoint,filter=value.filter,initial=value.initial;if(!validNegentropyHex(initial))return null;
      const query=captureNegentropyScope({endpoint,filter}as NegentropyQueryScope);
      // Each role its own scope: family facts on the device connection, the identity's gift wraps on the identity connection only.
      if(!query||isIdentityWrapScope(query)!==(type==='identity-neg-start'))return null;
      return Object.freeze({type,scope,request:id,...query,initial})as HostNegentropyMessage;
    }
    if(type==='neg-reply'){
      if(!keys(value,['type','scope','request','sequence','reply']))return null;const turn=value.sequence,reply=captureNegentropyWireReply(value.reply);return sequence(turn)&&reply?Object.freeze({type,scope,request:id,sequence:turn,reply}):null;
    }
    if(!keys(value,['type','scope','request','authId','result']))return null;const authId=value.authId,result=captureAuth(value.result);return request(authId)&&result?Object.freeze({type,scope,request:id,authId,result}):null;
  }catch{return null;}
}
export function captureWorkerNegentropyMessage(value:unknown):WorkerNegentropyMessage|null {
  try{
    if(!object(value))return null;const type=value.type;if(!['neg-exchange','neg-authenticate','neg-result','neg-settled','neg-retirement-failed'].includes(type as string))return null;
    const scope=captureWorkerScope(value.scope),id=value.request;if(!scope||!request(id))return null;
    if(type==='neg-exchange'){
      if(!keys(value,['type','scope','request','sequence','frame']))return null;const turn=value.sequence,frame=value.frame;return sequence(turn)&&validNegentropyHex(frame)?Object.freeze({type,scope,request:id,sequence:turn,frame}):null;
    }
    if(type==='neg-authenticate'){
      if(!keys(value,['type','scope','request','authId','endpoint','challenge']))return null;const authId=value.authId,endpoint=value.endpoint,challenge=value.challenge;
      if(!request(authId)||typeof endpoint!=='string'||!endpoint.length||endpoint.length>4096||typeof challenge!=='string'||challenge.length>1024||new TextEncoder().encode(challenge).byteLength>1024)return null;
      return Object.freeze({type,scope,request:id,authId,endpoint,challenge});
    }
    if(type==='neg-result'){
      if(!keys(value,['type','scope','request','result']))return null;const result=captureNegentropySummary(value.result);return result?Object.freeze({type,scope,request:id,result}):null;
    }
    return(type==='neg-settled'||type==='neg-retirement-failed')&&keys(value,['type','scope','request'])?Object.freeze({type,scope,request:id}):null;
  }catch{return null;}
}
