// Explicit development check. Compiles only pinned, hash-verified C++ headers;
// never invokes an upstream build script or imports production network code.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { execFileSync, spawnSync } from 'node:child_process';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const args=process.argv.slice(2),record=args.includes('--record');
const paths=args.filter(arg=>arg!=='--record');
if(paths.length!==1)throw new Error('Usage: node scripts/negentropy-reference.mjs <pinned-reference-checkout> [--record]');
const checkout=resolve(paths[0]),fixture=join(root,'test/negentropy');
const provenance=JSON.parse(readFileSync(join(fixture,'provenance.json'),'utf8'));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:checkout,encoding:'utf8'}).trim();
if(revision!==provenance.revision)throw new Error('Reference revision differs from provenance');
for(const [path,digest] of Object.entries(provenance.files)){
  if(hash(readFileSync(join(checkout,path)))!==digest)throw new Error(`Reference header differs: ${path}`);
}
const gitDir=resolve(root,execFileSync('git',['rev-parse','--git-dir'],{cwd:root,encoding:'utf8'}).trim());
const executableDir=mkdtempSync(join(gitDir,'negentropy-reference-'));
const outputDir=mkdtempSync(join(tmpdir(),'fathom-negentropy-candidate-'));
try{
  const binary=join(executableDir,'peer'),candidate=join(outputDir,'transcripts.json');
  execFileSync('g++',['-std=c++20','-O2','-I',join(checkout,'cpp'),join(fixture,'reference-peer.cpp'),'-lcrypto','-o',binary],{cwd:root,stdio:'inherit'});
  const run=spawnSync(process.execPath,[join(root,'node_modules/vitest/vitest.mjs'),'run','test/negentropy/reference.dev.test.ts'],{
    cwd:root,stdio:'inherit',env:{...process.env,FATHOM_NEGENTROPY_REFERENCE:binary,FATHOM_NEGENTROPY_TRANSCRIPT_OUTPUT:candidate}
  });
  if(run.error)throw run.error;
  if(run.status!==0)throw new Error('Independent reference conformance failed');
  const raw=readFileSync(candidate),corpus=JSON.parse(raw);
  if(corpus.revision!==provenance.revision)throw new Error('Candidate provenance differs');
  if(record){
    const packed=gzipSync(raw,{mtime:0});
    writeFileSync(join(fixture,'transcripts.json.gz'),packed);
    provenance.transcriptSha256=hash(raw);provenance.packedSha256=hash(packed);
    provenance.cases=corpus.records.map(r=>({name:r.name,turns:r.exchanges.length,progress:r.progress}));
    writeFileSync(join(fixture,'provenance.json'),JSON.stringify(provenance,null,2)+'\n');
    console.info(`Recorded ${corpus.records.length} explicitly regenerated reference exchanges; review fixture/provenance changes.`);
  }else if(hash(raw)!==provenance.transcriptSha256)throw new Error('Reference transcript changed; review before explicit --record');
  else console.info(`Pinned reference reproduces all ${corpus.records.length} transcripts.`);
}finally{rmSync(executableDir,{recursive:true,force:true});rmSync(outputDir,{recursive:true,force:true});}
