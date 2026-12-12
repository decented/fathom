/** Exact closed incarnation/configuration/build scope. Version4 has no NEG channel. */
export interface WorkerScope { protocol:5; instance:string; revision:string; build:string }
export function captureWorkerScope(value:unknown):WorkerScope|null {
  try{
    if(typeof value!=='object'||value===null||Array.isArray(value))return null;
    const source=value as Record<string,unknown>,keys=Object.keys(source);if(keys.length!==4||!['protocol','instance','revision','build'].every(key=>Object.hasOwn(source,key)))return null;
    const protocol=source.protocol,instance=source.instance,revision=source.revision,build=source.build;
    if(protocol!==5||typeof instance!=='string'||!/^[0-9a-f]{32}$/.test(instance)||typeof revision!=='string'||!revision.length||revision.length>128||typeof build!=='string'||!build.length||build.length>128)return null;
    return Object.freeze({protocol:5,instance,revision,build});
  }catch{return null;}
}
export function sameWorkerScope(a:WorkerScope,b:WorkerScope):boolean {return a.protocol===b.protocol&&a.instance===b.instance&&a.revision===b.revision&&a.build===b.build;}
