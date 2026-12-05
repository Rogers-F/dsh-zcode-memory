#!/usr/bin/env node
// Read only from the exact Git object; do not run tooling, install, or write in the reference checkout.
// Run from the isolation workspace: node plugin/scripts/parity-oracle.mjs [--upstream /path/to/ZCode]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root=path.dirname(plugin),deps=path.join(root,'upstream-test');
const reportDir=path.resolve(process.env.ZCODE_ORACLE_EVIDENCE_DIR??path.join(root,'evidence'));
assert.ok(reportDir===path.join(root,'evidence')||reportDir.startsWith(path.join(root,'evidence')+path.sep),'report must remain inside the isolation evidence directory');
const evidence=path.join(reportDir,'upstream.json');
const pinned = 'a4b4445141eb7d3b3e99eada9292775383bfc44e';
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--upstream')) throw Error('Usage: node plugin/scripts/parity-oracle.mjs [--upstream CHECKOUT]');
const referencePath = args[1] ?? process.env.ZCODE_ORACLE_CHECKOUT;
if (!referencePath) throw Error('Pass --upstream /path/to/readonly/ZCode, or set ZCODE_ORACLE_CHECKOUT.');
const checkout = path.resolve(referencePath);
const git = (...args) => execFileSync('git',['--no-optional-locks','-C',checkout,...args],{maxBuffer: 4*1024*1024,env:{PATH:process.env.PATH,LANG:'C',LC_ALL:'C',HOME:path.join(deps,'.npm-home'),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'}});
const hash = s => createHash('sha256').update(s).digest('hex');
assert.equal(git('rev-parse',`${pinned}^{commit}`).toString().trim(),pinned);
assert.ok(fs.existsSync(path.join(deps,'node_modules/vitest/vitest.mjs')), 'First install the pinned dependencies in upstream-test (see evidence.setup).');
const tool = name => JSON.parse(fs.readFileSync(path.join(deps,'node_modules',name,'package.json'),'utf8')).version;
assert.equal(tool('vitest'),'4.1.5');
for(const dir of [deps,path.dirname(evidence)])assert.equal(fs.realpathSync(dir),dir,'refusing a redirected output root');
const tmp = path.join(deps,'tmp');fs.mkdirSync(tmp,{recursive:true});assert.equal(fs.realpathSync(tmp),tmp);
const run = fs.mkdtempSync(path.join(tmp,'oracle-'));
const core='apps/zcode-cli/packages/core',contracts='apps/zcode-cli/packages/contracts/src';
const originalTests=['memory-extraction','project-memory-retrieval-branch','persistent-agent-memory','memory-dream','memory-recall'];
const report={format:1, reference:{tag:'v4.0.0',commit:pinned,gitObjects:true},setup:'In upstream-test: npm ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund (use workspace-local HOME, TMPDIR and npm cache). Install plugin dependencies under plugin only.',command:'node plugin/scripts/parity-oracle.mjs --upstream <read-only ZCode checkout>',host:{node:process.version,platform:process.platform,arch:process.arch,dependencies:Object.fromEntries(['vitest','vite','marked','yaml','unbash'].map(n=>[n,tool(n)]))}, unchanged:[], selectedSourceExcerpts:[], candidate:{packageVersion:JSON.parse(fs.readFileSync(path.join(plugin,'package.json'),'utf8')).version, testImports:{}},upstreamTests:[], comparisons:[], limitations:[
  'Five upstream test modules and their assertions are executed byte-for-byte, in real Vitest. This is a sparse runner, not the full upstream package graph. The top-level contract barrel and large runtime modules are pruned to exact used source excerpts (recorded below); no DSH or port function implements the upstream oracle.',
  'Source comparisons exercise isolated deterministic functions on the listed inputs. The upstream fixtures/mock FS or provider in its own original tests remain in place. They do not prove real-model equivalence, UI/SSH parity, permission-policy equivalence or production headless/turn hooks.',
  'This run does not run the whole ZCode CLI, desktop app, remote E2E, real-model benchmark or platform matrix. It is not proof all memory behavior matches. DSH-home vs .zcode locations, safety fences and optional enhanced Chinese behavior are out of scope for exact-byte path/gate comparison.'
]};
function put(rel,s){const target=path.resolve(run,rel);assert.ok(target.startsWith(run+path.sep));fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,s);}
function object(rel){return git('show',`${pinned}:${rel}`);}
function copy(rel,to=rel){const bytes=object(rel); put(to,bytes);report.unchanged.push({path:rel,sha256:hash(bytes)});}
function excerpt(rel,segments){const s=object(rel).toString('utf8');report.selectedSourceExcerpts.push({path:rel,ranges:segments,sourceSha256:hash(s)});const lines=s.split('\n');return segments.map(([a,b])=>lines.slice(a-1,b).join('\n')).join('\n');}
function absolutePluginModule(sub){const p=path.join(plugin,'src',sub);report.candidate.testImports[sub]=hash(fs.readFileSync(p));return JSON.stringify(p);}
function prepare(){
 for(const test of originalTests)copy(`${core}/tests/${test}.test.ts`);
 for(const file of ['extraction-prompt.md','dream-prompt.md','custom-agent-memory.md','custom-agent-scope-guidance.json','recalled-memory.md','selector-request.json'])copy(`${core}/tests/fixtures/memory/${file}`);
 for(const file of ['tests/memory-test-utils.ts','src/memory/extraction.ts','src/memory/memory-file-path.ts','src/memory/project-memory-retrieval-branch.ts','src/memory/project-root.ts','src/memory/index-content.ts','src/memory/origin-session.ts','src/memory/directory.ts','src/memory/dream.ts','src/memory/recall/types.ts','src/memory/recall/manifest.ts','src/memory/recall/index.ts','src/memory/recall/content.ts','src/memory/recall/selector.ts','src/subagent/persistent-memory.ts','src/subagent/persistent-memory-prompt.ts','src/subagent/general-purpose.ts','src/subagent/explore.ts','src/subagent/explore-tools.ts','src/subagent/tool-policy.ts','src/tool/tool-visibility.ts','src/tool/path-policy.ts','src/tool/path-normalization.ts','src/tool/read-file-state.ts','src/tool/handlers/bash-command-parser.ts','src/tool/handlers/guarded/options.ts','src/tool/handlers/guarded/wrappers.ts','src/tool/handlers/guarded/word.ts','src/model/auxiliary-model-options.ts'])copy(`${core}/${file}`);
 for(const file of ['interfaces/shared.ts','interfaces/file-system.port.ts','errors/index.ts'])copy(`${contracts}/${file}`);
 copy('packages/shared/src/conversation-message-projection-policy.ts');
 put(`${core}/src/runtime/helpers/conversation.ts`, 'import { getConversationModelOnlyTurnTriggerSource } from "@zcode/shared";\n'+excerpt(`${core}/src/runtime/helpers/conversation.ts`,[[26,34]]));
 put(`${core}/src/agent/message-history.ts`,excerpt(`${core}/src/agent/message-history.ts`,[[90,90]]));
 put(`${core}/src/runtime/methods/context.ts`,'import {isFileSystemPortError} from "@zcode/contracts";\n'+excerpt(`${core}/src/runtime/methods/context.ts`,[[1,1],[22,25],[30,33],[217,273]]));
 // Re-export of an unrelated Markdown profile parser is outside this suite; keep all executable profile functions.
 put(`${core}/src/subagent/profile.ts`,excerpt(`${core}/src/subagent/profile.ts`,[[1,6],[17,117]]));
 put(`${core}/tests/test-runtime-model.ts`,excerpt(`${core}/tests/test-runtime-model.ts`,[[16,32]]));
 put('narrow-contracts.ts',`export * from './${contracts}/interfaces/shared.ts';\nexport * from './${contracts}/interfaces/file-system.port.ts';\nexport * from './${contracts}/errors/index.ts';\n`+
   [excerpt('packages/shared/src/zcode-protocol/index.ts',[[2977,2980]]),excerpt(`${contracts}/model/index.ts`,[[110,127],[319,348],[457,461],[483,509]]),excerpt(`${contracts}/tracing/tracer.ts`,[[245,255]]),excerpt(`${contracts}/tools/plan-mode.ts`,[[10,11]]),excerpt(`${contracts}/tools/tool-search.ts`,[[4,5]])].join('\n'));
 put('vitest.config.mjs',`export default {cacheDir:${JSON.stringify(path.join(run,'cache'))},resolve:{alias:{'@zcode/contracts':${JSON.stringify(path.join(run,'narrow-contracts.ts'))},'@zcode/shared':${JSON.stringify(path.join(run,'packages/shared/src/conversation-message-projection-policy.ts'))}}},test:{include:['**/*.test.ts'],maxWorkers:1,fileParallelism:false,testTimeout:10000}};`);
 put('direct.test.ts',direct());
}
function direct(){const REF=`./${core}/src`;return `import {describe,it,expect} from 'vitest';
import * as ug from '${REF}/memory/extraction.ts'; import * as pg from ${absolutePluginModule('engine/extraction.js')};
import * as ui from '${REF}/memory/index-content.ts'; import * as ps from ${absolutePluginModule('storage.js')};
import * as up from '${REF}/memory/project-root.ts'; import * as uo from '${REF}/memory/origin-session.ts';
import * as ub from '${REF}/memory/project-memory-retrieval-branch.ts'; import * as pb from ${absolutePluginModule('engine/retrieval-branch.js')};
import * as ud from '${REF}/memory/dream.ts'; import * as pd from ${absolutePluginModule('engine/dream.js')};
import * as ua from '${REF}/subagent/persistent-memory.ts'; import * as uap from '${REF}/subagent/persistent-memory-prompt.ts';
import * as us from '${REF}/memory/recall/selector.ts'; import * as pr from ${absolutePluginModule('engine/recall.js')};
import * as pp from ${absolutePluginModule('prompts.js')};
const snapshot=messages=>({durableMessages:messages,boundaryMessageId:messages.at(-1)?.info.id,memoryRoot:'/oracle/memory',workingDirectory:'/oracle/project',workspaceRoot:'/oracle/project'});
const user=(text,extra={})=>({info:{id:'u',role:'user',...extra},parts:[{type:'text',text}]});
const mutate=file=>({info:{id:'w',role:'assistant'},parts:[{type:'tool',tool:'Write',state:{status:'error',input:{file_path:file}}}]});
describe('direct real functions: deterministic observations',()=>{
 for(const [name,rows,cursor] of [
  ['English eligible',[user('a lasting preference')]],['two words',[user('two words')]],['unspaced Chinese strict engine',[user('我喜欢用蓝色画图。')]],['explicitly spaced Chinese',[user('我 喜欢 蓝色')]],['model-only excluded',[user('a lasting preference',{visibility:'model-only'})]],['no backscan after missing cursor',[mutate('/oracle/memory/old.md'),user('a lasting preference')],'gone'],['attempt inside memory without .md',[user('a lasting preference'),mutate('/oracle/memory/failed')]],['lexical sibling not inside',[user('a lasting preference'),mutate('/oracle/memory-other/failed.md')]]
 ])it('gate: '+name,()=>expect(pg.evaluateMemoryExtraction(snapshot(rows),cursor)).toEqual(ug.evaluateMemoryExtraction(snapshot(rows),cursor)));
 for(const [name,value] of [['empty',''],['frontmatter','---\\nignored: yes\\n---\\n- fact'],['top-level HTML and fenced HTML','<!--omit-->\\n\\n@@ORACLE_CODE@@'],['line count',Array.from({length:201},(_,i)=>'- fact '+i).join('\\n')],['exact 25000','a'.repeat(25000)],['25001','a'.repeat(25001)],['omitted Unicode tail',Array.from({length:200},()=>'- fact').concat('🙂'.repeat(110)).join('\\n')]])it('index: '+name,()=>expect(ps.formatProjectMemoryIndexContent(value)).toBe(ui.formatProjectMemoryIndexContent(value)));
 for(const [name,input] of [['normal',{workspacePath:'/oracle/My Repo!'}],['nonlatin slug fallback',{workspacePath:'/oracle/中文项目'}],['source checkout alias',{workspacePath:'/oracle/wt/../source'}],['same path but explicit identity',{workspacePath:'/oracle/source',workspaceIdentity:'  named-space:remote  '} ]])it('project root: '+name,()=>{const args={...input,cliStorageRoot:'/storage'};expect(ps.resolveProjectMemoryRoot(args)).toBe(up.resolveProjectMemoryRoot(args));});
 for(const [name,content] of [['plain note','plain'],['metadata absent','---\\nname: note\\n---\\nbody'],['existing origin','---\\nmetadata:\\n  originSessionId: sess_first\\n---\\nbody'],['CRLF','---\\r\\nmetadata:\\r\\n  type: feedback\\r\\n---\\r\\nbody'],['invalid YAML','---\\nname: [\\n---\\nbody']])it('origin: '+name,()=>{const args={content,filePath:'/memory/note.md',memoryRoot:'/memory',sessionId:'sess_new'};expect(ps.stampMemoryOriginSessionId(args)).toBe(uo.stampMemoryOriginSessionId(args));});
 for(const enabled of [false,true])it('retrieval branch: '+enabled,()=>expect(pb.resolveProjectMemoryRetrievalBranch(enabled)).toBe(ub.resolveProjectMemoryRetrievalBranch(enabled)));
 for(const [name,lastAgo,scanAgo] of [['24h minus 1',86400000-1,600000],['10m minus 1',86400000,600000-1],['exact thresholds',86400000,600000]])it('Dream timing: '+name,()=>{const nowMs=1e10,args={nowMs,lastConsolidatedAtMs:nowMs-lastAgo,lastScanAtMs:nowMs-scanAgo};expect(pd.evaluateAutoDreamTiming(args)).toEqual(ud.evaluateAutoDreamTiming(args));});
 for(const scope of ['user','project','local'])it('custom prompt: '+scope,()=>{const args={rootDir:'/test/root',indexContent:'- [Fact](fact.md)',scope};expect(pp.buildPersistentAgentMemoryPrompt(args)).toBe(uap.buildPersistentAgentMemoryPrompt(args));});
 for(const [name,tools] of [['undefined',undefined],['empty',[]],['read only',['Read']],['already projected',['Read','Write','Edit']],['duplicate explicit tool entries cannot cancel projection',['Grep','Grep','Grep']]])it('tool projection: '+name,()=>{const defs={activeAgents:[{name:'reviewer',memory:'project',tools,disallowedTools:['Edit']}]},mem={enabled:true,use:true,storageRoot:'/storage'};expect(ps.projectPersistentAgentMemoryTools(defs,mem)).toEqual(ua.projectPersistentAgentMemoryTools(defs,mem));});
 for(const q of ['hello','hello there','我喜欢蓝色。','我 喜欢 蓝色'])it('recall eligibility: '+q,()=>expect(pr.isMemoryRecallQueryEligible(q)).toBe(us.isMemoryRecallQueryEligible(q)));
 it('provider extraction prompt with existing manifest',()=>{const args={messageCount:9,manifest:[{filename:'fact.md',description:'my note',mtimeMs:42,type:'project'}]};expect(pp.buildMemoryExtractionPrompt(args)).toBe(ug.buildMemoryExtractionPrompt(args));});
});`.replace('@@ORACLE_CODE@@','```html\\n<!--keep-->\\n```');}
function main(){
 prepare();const raw=path.join(run,'vitest-report.json');const bin=path.join(deps,'node_modules/vitest/vitest.mjs');
 const env={PATH:process.env.PATH,LANG:process.env.LANG ?? 'C',LC_ALL:process.env.LC_ALL ?? 'C',HOME:path.join(deps,'.npm-home'),TMPDIR:tmp,TMP:tmp,TEMP:tmp,XDG_CACHE_HOME:path.join(run,'cache'),VITEST_TELEMETRY_DISABLED:'1'};
 const out=spawnSync(process.execPath,[bin,'run','--config','vitest.config.mjs','--reporter=json',`--outputFile=${raw}`],{cwd:run,env,encoding:'utf8',timeout:90000,maxBuffer:8*1024*1024});
 report.runnerExit=out.status; if (!fs.existsSync(raw))throw Error(out.error?.message ?? (out.stderr+out.stdout).slice(-3500));
 const r=JSON.parse(fs.readFileSync(raw));
 for(const suite of r.testResults){const file=path.relative(run,suite.name);const rows=suite.assertionResults.map(x=>({name:x.fullName,status:x.status,...(x.failureMessages?.length?{error:x.failureMessages.join('\n').slice(0,1200)}:{})}));
 const target=file==='direct.test.ts'?report.comparisons:report.upstreamTests;
 target.push({file,status:suite.status,...(suite.message?{failure:suite.message.slice(0,1200)}:{}),cases:rows});}
 assert.equal(report.upstreamTests.length,originalTests.length); assert.equal(report.comparisons.length,1);
 const flatten=a=>a.flatMap(x=>x.cases);const summarize=a=>({cases:flatten(a).length,passed:flatten(a).filter(x=>x.status==='passed').length});
 report.summary={upstream:summarize(report.upstreamTests),direct:summarize(report.comparisons),runnerPassed:out.status===0&&r.success===true&&r.numPendingTests===0&&[...report.upstreamTests,...report.comparisons].every(x=>x.status==='passed'&&x.cases.length>0&&x.cases.every(c=>c.status==='passed'))};
 if(!report.summary.runnerPassed)process.exitCode=1;
}
try{main();}catch(e){report.error=e.message;process.exitCode=1;}finally{
 fs.writeFileSync(evidence,JSON.stringify(report,null,2)+'\n');console.log('ZCode '+pinned.slice(0,8),JSON.stringify(report.summary ?? report.error));
 if(process.exitCode)for(const s of [...report.upstreamTests,...report.comparisons].filter(s=>s.status!=='passed'))console.error(s.file,s.failure??s.cases.filter(c=>c.status!=='passed'));
 assert.equal(fs.realpathSync(run),run);assert.equal(path.dirname(run),tmp);assert.match(path.basename(run),/^oracle-/);fs.rmSync(run,{recursive:true,force:true});
}
