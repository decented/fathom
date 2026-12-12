import { expect, it, vi } from 'vitest';
import type { ProfileSession } from '../../app/runtime';
import { createOrdinarySessions } from './ordinary-bindings';
import { createPhysicalRetirement } from './physical-retirement';
import { createSetupLifecycle } from './setup-lifecycle';

for (const mode of ['source','target'] as const) {
  it.each(['captured','looked-up'] as const)(`fences %s comparison before its command getter during ${mode}`,async use=>{
    const resources=createPhysicalRetirement(),work=createPhysicalRetirement();
    const life=createSetupLifecycle({resources,work,stopOrdinary:async()=>{},retireSigners:async()=>{},renewOrdinary(){}});
    const command=vi.fn(()=>({result:Promise.resolve({kind:'refused',reason:'closed',counts:{have:0,need:0}}),settled:Promise.resolve(),cancel(){}}));
    const raw={compareFacts:command}as unknown as ProfileSession,session=createOrdinarySessions(life,resources)(raw,life.epoch()),captured=session.compareFacts;
    const getter=vi.fn(()=>command);Object.defineProperty(raw,'compareFacts',{get:getter});
    const entry=mode==='source'?life.source(()=>({close(){}})):life.target(()=>({close(){}}));
    try{
      await entry.ready;
      expect(()=>use==='captured'?captured({discloseHeldFactIdsAndTimes:true}):session.compareFacts({discloseHeldFactIdsAndTimes:true})).toThrow();
      expect(getter).not.toHaveBeenCalled();expect(command).not.toHaveBeenCalled();
    }finally{await entry.close();}
    if(mode==='target'){
      expect(()=>captured({discloseHeldFactIdsAndTimes:true})).toThrow();expect(()=>session.compareFacts({discloseHeldFactIdsAndTimes:true})).toThrow();expect(getter).not.toHaveBeenCalled();
    }else{session.compareFacts({discloseHeldFactIdsAndTimes:true});expect(getter).toHaveBeenCalledTimes(1);expect(command).toHaveBeenCalledOnce();}
  });
}
