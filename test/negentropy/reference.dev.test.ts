import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { fromHex, toHex } from '../../src/lib/core/bytes';
import { createNegentropyClient } from '../../src/lib/core/sync/negentropy/client';
import { casePoints, referenceCases } from './reference-cases';

/** Explicit development conformance run against a separately compiled pinned C++ peer. */
it.skipIf(!process.env.FATHOM_NEGENTROPY_REFERENCE)('interoperates with the independent C++ responder', async () => {
  const records = [];
  for(const scenario of referenceCases) {
    const local=casePoints(scenario.local,scenario),remote=casePoints(scenario.remote,scenario);
    const child=spawn(process.env.FATHOM_NEGENTROPY_REFERENCE!,[String(scenario.frameBytes??32768)],{stdio:['pipe','pipe','pipe']});
    const lines: string[]=[];
    let waiter: ((line:string)=>void)|undefined;
    let pendingReject: ((error:Error)=>void)|undefined;
    let failure: Error|undefined;
    const fail=(error:Error)=>{failure=error;pendingReject?.(error);};
    child.on('error',fail);
    child.on('exit',code=>{if(code!==0&&code!==null)fail(new Error(`reference exited ${code}`));});
    let error=''; child.stderr.on('data',chunk=>{error+=String(chunk);});
    const reader=createInterface({input:child.stdout});
    reader.on('line',line=>{if(waiter){const resolve=waiter;waiter=undefined;resolve(line);}else lines.push(line);});
    const next=()=>new Promise<string>((resolve,reject)=>{
      if(failure){reject(failure);return;}
      if(lines.length){resolve(lines.shift()!);return;}
      pendingReject=reject;
      const timer=setTimeout(()=>{waiter=undefined;reject(new Error(`reference timeout ${scenario.name}: ${error}`));},10000);
      waiter=line=>{clearTimeout(timer);pendingReject=undefined;resolve(line);};
    });
    try {
      for(const point of remote) child.stdin.write(`item ${point.createdAt} ${point.id}\n`);
      child.stdin.write('seal\n');expect(await next()).toBe('ready');
      const opened=createNegentropyClient(local,{maxItems:16384,frameBytes:scenario.frameBytes??32768});
      if(opened.kind!=='ready') throw new Error(JSON.stringify(opened));
      let step=opened.client.start();
      const have=new Set<string>(),need=new Set<string>(),exchanges: {query:string;response:string}[]=[];
      while(step.kind==='continue') {
        step.haveIds.forEach(id=>have.add(id));step.needIds.forEach(id=>need.add(id));
        const query=toHex(step.frame);child.stdin.write(`msg ${query}\n`);
        const response=await next();exchanges.push({query,response});
        step=opened.client.receive(fromHex(response));
      }
      if(step.kind==='finished') {step.haveIds.forEach(id=>have.add(id));step.needIds.forEach(id=>need.add(id));}
      const remoteIds=new Set(remote.map(p=>p.id)),localIds=new Set(local.map(p=>p.id));
      expect(exchanges.length,scenario.name).toBeLessThanOrEqual(64);
      if(scenario.expectedBound){
        expect(step).toMatchObject({kind:'bounded',reason:scenario.expectedBound});
        expect([...need].every(id=>remoteIds.has(id)&&!localIds.has(id))).toBe(true);
        expect(need.size).toBeLessThan(remoteIds.size);
      }else{
        expect(step.kind,`${scenario.name}: ${JSON.stringify(step)}`).toBe('finished');
        expect([...have].sort(),scenario.name).toEqual(local.filter(p=>!remoteIds.has(p.id)).map(p=>p.id).sort());
        expect([...need].sort(),scenario.name).toEqual(remote.filter(p=>!localIds.has(p.id)).map(p=>p.id).sort());
      }
      records.push({name:scenario.name,exchanges,progress:step.progress});
      console.info(`reference ${scenario.name}: ${exchanges.length} turns, ${step.progress.work} work, ${step.progress.bytes} bytes`);
    } finally {child.stdin.end();child.kill();reader.close();}
  }
  if(process.env.FATHOM_NEGENTROPY_TRANSCRIPT_OUTPUT) writeFileSync(process.env.FATHOM_NEGENTROPY_TRANSCRIPT_OUTPUT,JSON.stringify({revision:'b3687652922785c6f3b6c00684f51c6977965784',records},null,2)+'\n');
},60000);
