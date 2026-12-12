import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { fromHex, toHex } from '../../src/lib/core/bytes';
import { createNegentropyClient } from '../../src/lib/core/sync/negentropy/client';
import { casePoints, referenceCases } from './reference-cases';
import provenance from './provenance.json';

const packed=readFileSync(new URL('./transcripts.json.gz',import.meta.url));
const raw=gunzipSync(packed);
const corpus=JSON.parse(raw.toString()) as {revision:string;records:{name:string;exchanges:{query:string;response:string}[]}[]};
it('pins the independent reference and exact recorded bytes',()=>{
  expect(corpus.revision).toBe(provenance.revision);
  expect(createHash('sha256').update(packed).digest('hex')).toBe(provenance.packedSha256);
  expect(createHash('sha256').update(raw).digest('hex')).toBe(provenance.transcriptSha256);
  expect(corpus.records.map(r=>r.name)).toEqual(referenceCases.map(r=>r.name));
});
for(const scenario of referenceCases) it(`replays pinned C++ peer: ${scenario.name}`,()=>{
  const local=casePoints(scenario.local,scenario),remote=casePoints(scenario.remote,scenario);
  const opened=createNegentropyClient(local,{maxItems:16384,frameBytes:scenario.frameBytes??32768});
  if(opened.kind!=='ready')throw new Error(JSON.stringify(opened));
  let step=opened.client.start();
  const have=new Set<string>(),need=new Set<string>();
  const record=corpus.records.find(r=>r.name===scenario.name)!;
  expect(record.exchanges.length).toBeLessThanOrEqual(64);
  for(const exchange of record.exchanges){
    if(step.kind!=='continue')throw new Error(JSON.stringify(step));
    expect(toHex(step.frame)).toBe(exchange.query);
    step.haveIds.forEach(id=>have.add(id));step.needIds.forEach(id=>need.add(id));
    step=opened.client.receive(fromHex(exchange.response));
  }
  const theirs=new Set(remote.map(p=>p.id)),ours=new Set(local.map(p=>p.id));
  if(scenario.expectedBound){
    expect(step).toMatchObject({kind:'bounded',reason:scenario.expectedBound});
    expect([...need].every(id=>theirs.has(id)&&!ours.has(id))).toBe(true);
    expect(need.size).toBeLessThan(theirs.size);
    return;
  }
  if(step.kind!=='finished')throw new Error(JSON.stringify(step));
  step.haveIds.forEach(id=>have.add(id));step.needIds.forEach(id=>need.add(id));
  expect([...have].sort()).toEqual(local.filter(p=>!theirs.has(p.id)).map(p=>p.id).sort());
  expect([...need].sort()).toEqual(remote.filter(p=>!ours.has(p.id)).map(p=>p.id).sort());
  expect(step.agreement).toBe('peer-reported');
  expect(step.progress.work).toBeLessThanOrEqual(1048576);
});
