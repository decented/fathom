import { createNegentropyClient, type ClientOptions, type NegentropyClient, type Progress, type Step } from './negentropy/client';
import type { FactInventoryResult, FactInventorySnapshot, FactReconciliationOperation, FactReconciliationRefusal, FactReconciliationResult, FactReconciliationStep } from './finite-receive-types';

const fields=['maxItems','frameBytes','maxTurns','maxBytes','maxWork']as const;
const defaults:Required<ClientOptions>={maxItems:4096,frameBytes:32768,maxTurns:64,maxBytes:4194304,maxWork:1048576};
const maxima:Required<ClientOptions>={...defaults,maxItems:16384};
/** Called only inside the private inventory generation, never before its admission. */
export function captureFactReconciliationOptions(input:unknown,current:()=>void):Required<ClientOptions>|null {
  current();
  try{
    if(typeof input!=='object'||input===null||Array.isArray(input))return null;
    const keys=Object.keys(input);current();if(keys.some(key=>!fields.includes(key as typeof fields[number])))return null;
    const value={}as {-readonly [K in keyof Required<ClientOptions>]:Required<ClientOptions>[K]};
    for(const key of fields){current();const requested=(input as ClientOptions)[key];current();const limit=requested===undefined?defaults[key]:requested;if(!Number.isSafeInteger(limit)||limit<(key==='frameBytes'?4096:1)||limit>maxima[key])return null;value[key]=limit;}
    return Object.freeze(value);
  }catch{current();return null;}
}
export type ReconciliationCapture=Exclude<FactInventoryResult,{kind:'ready'}>|{kind:'ready';inventory:FactInventorySnapshot;options:Required<ClientOptions>;skipped:ReadonlySet<string>};
export interface FactReconciliationPorts {
  /** Actual State plus exact private inventory fence, including its private retired flag. */
  current():void;
  capture():Promise<ReconciliationCapture>;
  reason(cause:unknown):FactReconciliationRefusal;
  release():void;
}
export interface OwnedFactReconciliation {result:Promise<FactReconciliationResult>;retire(reason:FactReconciliationRefusal):void}
const NativeController=AbortController,nativeAbort=AbortController.prototype.abort;
const zero=():Progress=>Object.freeze({turns:0,bytes:0,work:0,idOccurrences:0,have:0,need:0});
/** No transport or disclosure grant. Its issuer reserves the actual Core slot before construction. */
export function createOwnedFactReconciliation(ports:FactReconciliationPorts):OwnedFactReconciliation {
  const controller=new NativeController();let starting=true,invoking=0,finished=false,stopped:FactReconciliationRefusal|'completed'|null=null,client:NegentropyClient|null=null,last=zero();
  let resolveSettled!:()=>void;const settled=new Promise<void>(yes=>{resolveSettled=yes;});
  function finish():void {
    if(finished||!stopped||starting||invoking)return;finished=true;
    const previous=client;client=null;previous?.cancel();ports.release();resolveSettled();
  }
  function retire(reason:FactReconciliationRefusal|'completed'):void {
    if(finished||stopped)return;invoking++;
    try{stopped=reason;const previous=client;client=null;previous?.cancel();nativeAbort.call(controller,reason);}
    finally{invoking--;finish();}
  }
  function reason(cause?:unknown):FactReconciliationRefusal {return stopped&&stopped!=='completed'?stopped:ports.reason(cause);}
  function check():void {
    if(stopped)throw stopped;ports.current();if(stopped)throw stopped;
  }
  function refusal(cause?:unknown):FactReconciliationStep {
    return Object.freeze({kind:'refused',reason:stopped==='completed'?'wrong-state':reason(cause),progress:last});
  }
  function exchange(frame:Uint8Array):FactReconciliationStep {
    if(stopped||finished)return refusal();
    if(invoking)return Object.freeze({kind:'refused',reason:'busy',progress:last});
    invoking++;
    try{
      check();const value=client!.receive(frame);check();
      if(value.kind!=='continue'){retire('completed');ports.current();}
      last=value.progress;return value;
    }catch(cause){const why=reason(cause);retire(why);return Object.freeze({kind:'refused',reason:why,progress:last});}
    finally{invoking--;finish();}
  }
  const result=Promise.resolve().then(async():Promise<FactReconciliationResult>=>{
    try{
      check();const capture=await ports.capture();check();
      if(capture.kind!=='ready'){retire(capture.reason);return capture;}
      const created=createNegentropyClient(capture.inventory.points,capture.options,capture.skipped);check();
      if(created.kind!=='ready'){const why=created.reason==='items'?'budget-exhausted':created.reason==='invalid-inventory'?'storage-error':'invalid-options';retire(why);return{kind:'refused',reason:why};}
      client=created.client;const initial:Step=client.start();check();
      if(initial.kind!=='continue'){
        retire('completed');ports.current();
        if(initial.kind==='bounded')return initial;
        return{kind:'refused',reason:initial.kind==='refused'?initial.reason:'invalid-input'};
      }
      last=initial.progress;
      const operation:FactReconciliationOperation=Object.freeze({scope:capture.inventory.scope,revision:capture.inventory.revision,initial:initial.frame,signal:controller.signal,settled,exchange,cancel:()=>retire('cancelled')});
      check();return{kind:'ready',operation};
    }catch(cause){const why=reason(cause);retire(why);return{kind:'refused',reason:why};}
    finally{starting=false;finish();}
  });
  return{result,retire};
}
