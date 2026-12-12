import type { InventoryPoint } from '../../src/lib/core/sync/negentropy/client';
import { createHash } from 'node:crypto';

/** Test-only deterministic inputs; never imported by the application. */
export interface ReferenceCase { name: string; local: number[]; remote: number[]; time: number; spread?: boolean; frameBytes?: number; hashed?: boolean; expectedBound?: 'turns' }
const sequence = (count: number, offset = 0, step = 1) => Array.from({length:count},(_,i) => offset+i*step);
export const referenceCases: ReferenceCase[] = [
  {name:'empty',local:[],remote:[],time:0},
  {name:'empty-client',local:[],remote:[1],time:0},
  {name:'empty-server',local:[1],remote:[],time:0},
  {name:'single-disjoint',local:[1],remote:[2],time:0},
  ...[127,128,2147483647,2147483648,4294967295,4294967296,Number.MAX_SAFE_INTEGER].map(time => ({name:`timestamp-${time}`,local:sequence(64),remote:sequence(64,32),time})),
  {name:'identical-ties',local:sequence(256),remote:sequence(256),time:7},
  {name:'prefix-disjoint',local:sequence(256,0,2),remote:sequence(256,1,2),time:7,frameBytes:4096},
  {name:'spread-overlap',local:sequence(1024),remote:sequence(1024,512),time:4294967296,spread:true,frameBytes:4096},
  {name:'fragment-empty-client',local:[],remote:sequence(4096),time:9,frameBytes:4096},
  {name:'4096-ties-overlap',local:sequence(4096),remote:sequence(4096,2048),time:9,frameBytes:4096},
  {name:'16384-ties-identical',local:sequence(16384),remote:sequence(16384),time:9,frameBytes:4096},
  {name:'16384-ties-disjoint',local:sequence(16384,0,2),remote:sequence(16384,1,2),time:9,frameBytes:32768,hashed:true},
  {name:'bounded-fragmented-16384',local:[],remote:sequence(16384),time:9,frameBytes:4096,hashed:true,expectedBound:'turns'},
  ...Array.from({length:8},(_,seed)=>({name:`hashed-overlap-${seed}`,local:sequence(200+seed*31,0,2),remote:sequence(160+seed*41,seed*17,3),time:2147483648+seed,frameBytes:4096,hashed:true}))
];
export function casePoints(values: number[], scenario: ReferenceCase): InventoryPoint[] {
  return values.map(n => ({createdAt:scenario.time+(scenario.spread?n:0),id:scenario.hashed?createHash('sha256').update(`negentropy-reference-${n}`).digest('hex'):n.toString(16).padStart(64,'0')}));
}
