import { createReadStream } from 'node:fs';
import { readdir, stat, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import path from 'node:path';
const fields=['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens'];
const num=x=>Number.isSafeInteger(x)&&x>=0?x:0;
export async function* walk(dir){ let list; try{list=await readdir(dir,{withFileTypes:true})}catch(e){if(e.code==='ENOENT')return;throw e} for(const x of list){const p=path.join(dir,x.name);if(x.isDirectory())yield* walk(p);else if(x.isFile())yield p;} }
export async function parseCodex(file){
 let meta={},model='unknown',prev=null,events=[],quotas=[],warnings=0,turns=0;
 const lines=createInterface({input:createReadStream(file),crlfDelay:Infinity});
 for await(const line of lines){if(!line.trim())continue;let r;try{r=JSON.parse(line)}catch{warnings++;continue}const p=r.payload??{};
 if(r.type==='session_meta'){meta={...meta,...p};model=p.model??model;}
 if(r.type==='turn_context')model=p.model??model;
 if(r.type!=='event_msg')continue;
 if(p.type==='task_complete'||p.type==='turn_complete')turns++;
 if(p.type!=='token_count')continue;
 const time=Date.parse(r.timestamp);if(!Number.isFinite(time)){warnings++;continue;}
 if(p.rate_limits){for(const slot of ['primary','secondary']){const q=p.rate_limits[slot];if(q&&Number.isFinite(q.used_percent))quotas.push({time,slot,percent:q.used_percent,minutes:q.window_minutes??null,reset:q.resets_at??null,limit:p.rate_limits.limit_id??'default'});}}
 const t=p.info?.total_token_usage;if(!t||!Number.isSafeInteger(t.input_tokens)||!Number.isSafeInteger(t.output_tokens)){continue;}
 const next=Object.fromEntries(fields.map(k=>[k,num(t[k])]));
 if(prev&&(next.input_tokens<prev.input_tokens||next.output_tokens<prev.output_tokens)){warnings++;continue;}
 const d=Object.fromEntries(fields.map(k=>[k,Math.max(0,next[k]-(prev?.[k]??0))]));prev=next;
 if(!d.input_tokens&&!d.output_tokens)continue;
 const cached=Math.min(d.input_tokens,d.cached_input_tokens), reasoning=Math.min(d.output_tokens,d.reasoning_output_tokens);
 if(cached!==d.cached_input_tokens||reasoning!==d.reasoning_output_tokens)warnings++;
 events.push({time,model,input:d.input_tokens,cached,output:d.output_tokens,reasoning});
 }
 return {id:meta.id??file,project:meta.cwd??'unknown',started:Date.parse(meta.timestamp)||events[0]?.time||0,events,quotas,warnings,turns};
}
export async function fingerprint(root){const files=[];const names=['AGENTS.md','CLAUDE.md','GEMINI.md','.cursor/rules','.agents/skills','.codex/skills','.graphify','graphify-out/GRAPH_REPORT.md'];for(const name of names){const p=path.join(root,name);try{const s=await stat(p);const entries=s.isFile()?[p]:await collect(walk(p));for(const f of entries.sort().slice(0,200)){const st=await stat(f);if(st.size>1024*1024)continue;files.push({path:path.relative(root,f),hash:createHash('sha256').update(await readFile(f)).digest('hex')});}}catch{}}files.sort((a,b)=>a.path.localeCompare(b.path));return {files,hash:createHash('sha256').update(JSON.stringify(files)).digest('hex'),captured:new Date().toISOString()};}
async function collect(it){const a=[];for await(const x of it)a.push(x);return a;}
