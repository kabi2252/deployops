import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFile,writeFile,mkdtemp,rm,rename,mkdir} from 'node:fs/promises';
import {join,resolve,extname} from 'node:path';
import {tmpdir} from 'node:os';
import {Pool} from 'pg';
import {projectInput,encrypt,decrypt,equal,validWebhook,containerNames,nginxConfig,memoryBytes} from './core.mjs';

const env=process.env, db=new Pool({connectionString:env.DATABASE_URL});
if(!env.ADMIN_TOKEN||!env.WEBHOOK_SECRET||!/^[a-f0-9]{64}$/i.test(env.SECRETS_KEY||''))throw Error('Missing platform credentials. Run setup.');
const network=env.RUNTIME_NETWORK||'deployops-runtime', proxy=env.PROXY_CONTAINER||'deployops-proxy', routeFile='/routes/apps.conf';
const query=(sql,params=[])=>db.query(sql,params);
const rows=async(sql,p=[]) => (await query(sql,p)).rows;
const one=async(sql,p=[]) => (await rows(sql,p))[0];
const log=async(id,message)=>query('INSERT INTO logs(deployment_id,message) VALUES($1,$2)',[id,String(message).slice(0,12000)]);
const status=(id,s)=>query('UPDATE deployments SET status=$2,updated_at=now() WHERE id=$1',[id,s]);
await query(`
CREATE TABLE IF NOT EXISTS projects(id serial PRIMARY KEY,slug text UNIQUE NOT NULL,repo text NOT NULL,branch text NOT NULL,port integer NOT NULL,replicas integer NOT NULL,health text NOT NULL,active_id integer,previous_id integer,healthy boolean DEFAULT false,created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS deployments(id serial PRIMARY KEY,project_id integer REFERENCES projects(id),status text DEFAULT 'queued',commit_sha text,trigger text DEFAULT 'manual',containers text[] DEFAULT '{}',created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS logs(id bigserial PRIMARY KEY,deployment_id integer REFERENCES deployments(id),message text NOT NULL,created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS secrets(project_id integer REFERENCES projects(id),name text NOT NULL,ciphertext text NOT NULL,PRIMARY KEY(project_id,name));
CREATE TABLE IF NOT EXISTS deliveries(id text PRIMARY KEY,created_at timestamptz DEFAULT now());
`);
await query("UPDATE deployments SET status='failed',updated_at=now() WHERE status IN ('building','starting','verifying','switching')");
await query("UPDATE deployments SET status='success',updated_at=now() WHERE id IN (SELECT active_id FROM projects WHERE active_id IS NOT NULL) AND status='failed'");
await mkdir('/routes',{recursive:true});

function command(bin,args,{cwd,timeout=120000,onLine}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(bin,args,{cwd,env:{...env,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},stdio:['ignore','pipe','pipe']});
    let output='',pending='',timed=false,logs=Promise.resolve();
    const emit=(line)=>{if(onLine&&line)logs=logs.then(()=>onLine(line)).catch(e=>console.error('Log insert failed',e.message));};
    const consume=chunk=>{const str=chunk.toString();output=(output+str).slice(-200000);pending+=str;let i;while((i=pending.indexOf('\n'))>=0){emit(pending.slice(0,i).trimEnd());pending=pending.slice(i+1);}if(pending.length>12000){emit(pending.slice(0,12000));pending='';}};
    child.stdout.on('data',consume);child.stderr.on('data',consume);
    const timer=setTimeout(()=>{timed=true;child.kill('SIGKILL');},timeout);
    child.on('error',e=>{clearTimeout(timer);reject(e);});
    child.on('close',async code=>{clearTimeout(timer);emit(pending);await logs;if(code===0&&!timed)resolve(output.trim());else reject(Error(bin+' exited '+(timed?'after timeout':code)+': '+output.slice(-1500)));});
  });
}
const docker=(args,opts)=>command('docker',args,opts);
async function removeContainers(names){for(const name of names||[])await docker(['rm','-f',name]).catch(()=>{});}
async function ready(names,port,health,tries=20){
  if(!names?.length)return false;
  for(let i=0;i<tries;i++){
    const results=await Promise.all(names.map(async name=>{try{const r=await fetch('http://'+name+':'+port+health,{signal:AbortSignal.timeout(2500),redirect:'manual'});await r.body?.cancel();return r.ok;}catch{return false;}}));
    if(results.every(Boolean))return true;
    if(i<tries-1)await new Promise(r=>setTimeout(r,2000));
  }return false;
}
async function routes(override){
  const active=await rows('SELECT p.slug,p.port,d.containers FROM projects p JOIN deployments d ON d.id=p.active_id');
  const list=override?[...active.filter(x=>x.slug!==override.slug),override]:active;
  return nginxConfig(list.filter(x=>x.containers.length));
}
async function switchRoute(override){
  const old=await readFile(routeFile,'utf8').catch(()=> '');
  const next=await routes(override);
  await writeFile(routeFile+'.tmp',next);await rename(routeFile+'.tmp',routeFile);
  try{await docker(['exec',proxy,'nginx','-t']);await docker(['exec',proxy,'nginx','-s','reload']);}
  catch(e){await writeFile(routeFile+'.tmp',old);await rename(routeFile+'.tmp',routeFile);await docker(['exec',proxy,'nginx','-s','reload']).catch(()=>{});throw e;}
}
async function rollback(p,reason='Manual rollback'){
  if(!p.previous_id)throw Error('No previous release is available.');
  const previous=await one('SELECT * FROM deployments WHERE id=$1',[p.previous_id]);
  if(!previous||!await ready(previous.containers,p.port,p.health,3))throw Error('Previous release is not ready.');
  await switchRoute({slug:p.slug,port:p.port,containers:previous.containers});
  try{await query('UPDATE projects SET active_id=$2,previous_id=$3,healthy=true WHERE id=$1',[p.id,previous.id,p.active_id]);}
  catch(e){await switchRoute().catch(()=>{});throw e;}
  if(p.active_id)await log(p.active_id,reason+' → release #'+previous.id);
  await log(previous.id,'Traffic restored to this release.');
}
async function deploy(d){
  const p=await one('SELECT * FROM projects WHERE id=$1',[d.project_id]), names=containerNames(p.slug,d.id,p.replicas);
  const work=await mkdtemp(join(tmpdir(),'deployops-'));const source=join(work,'source');
  try{
    await log(d.id,'Fetching '+p.repo+' • '+p.branch);await status(d.id,'building');
    await command('git',['clone','--depth','1','--single-branch','--branch',p.branch,'--',p.repo+'.git',source],{timeout:120000,onLine:l=>log(d.id,l)});
    const sha=await command('git',['rev-parse','HEAD'],{cwd:source});
    await query('UPDATE deployments SET commit_sha=$2,containers=$3 WHERE id=$1',[d.id,sha,names]);
    const image='deployops/'+p.slug+':'+d.id;
    await log(d.id,'Building container image '+image);
    await docker(['build','--label','deployops.project='+p.slug,'-t',image,source],{timeout:900000,onLine:l=>log(d.id,l)});
    await status(d.id,'starting');
    const secrets=await rows('SELECT name,ciphertext FROM secrets WHERE project_id=$1',[p.id]);
    const envFile=join(work,'runtime.env');
    await writeFile(envFile,secrets.map(s=>s.name+'='+decrypt(s.ciphertext,env.SECRETS_KEY)).join('\n'),{mode:0o600});
    for(const name of names){
      await docker(['run','-d','--name',name,'--network',network,'--label','deployops.managed=true','--label','deployops.project='+p.slug,'--memory','512m','--cpus','1','--pids-limit','256','--cap-drop','ALL','--security-opt','no-new-privileges','--restart','unless-stopped','--env-file',envFile,image]);
      await log(d.id,'Started '+name);
    }
    await status(d.id,'verifying');await log(d.id,'Checking readiness on '+p.health);
    if(!await ready(names,p.port,p.health))throw Error('Readiness check failed; current release remains live.');
    await status(d.id,'switching');await log(d.id,'All replicas ready. Switching NGINX traffic.');
    await switchRoute({slug:p.slug,port:p.port,containers:names});
    try{
      await query('UPDATE projects SET previous_id=active_id,active_id=$2,healthy=true WHERE id=$1',[p.id,d.id]);
    }catch(e){await switchRoute().catch(()=>{});throw e;}
    await status(d.id,'success');await log(d.id,'Deployment live at http://'+p.slug+'.localhost:'+(env.PUBLIC_PORT||8080));
    if(p.previous_id){const stale=await one('SELECT containers FROM deployments WHERE id=$1',[p.previous_id]);await removeContainers(stale?.containers);}
  }catch(e){
    // Never remove an active release even if a status or log write fails after cutover.
    const current=await one('SELECT active_id FROM projects WHERE id=$1',[p.id]).catch(()=>null);
    if(!current){console.error('Deployment state uncertain; retaining candidate containers for reconciliation.');return;}
    if(current?.active_id===d.id){await status(d.id,'success').catch(()=>{});return;}
    await removeContainers(names);await status(d.id,'failed');await log(d.id,'FAILED: '+e.message);
  }finally{await rm(work,{recursive:true,force:true});}
}
let busy=false, stats=[],lastMonitor=0;
async function cycle(){
  if(busy)return;busy=true;
  try{
    const d=await one("SELECT * FROM deployments WHERE status='queued' ORDER BY id LIMIT 1");
    if(d)await deploy(d);
    if(Date.now()-lastMonitor>15000){
      lastMonitor=Date.now();
      const active=await rows('SELECT p.*,d.containers FROM projects p JOIN deployments d ON d.id=p.active_id');
      for(const p of active){
        const healthy=await ready(p.containers,p.port,p.health,2);
        await query('UPDATE projects SET healthy=$2 WHERE id=$1',[p.id,healthy]);
        if(!healthy&&p.previous_id){try{await rollback(p,'Automatic rollback: active release failed readiness');}catch(e){if(p.healthy)await log(p.active_id,'Automatic rollback unavailable: '+e.message);}}
      }
      const names=(await rows('SELECT d.containers FROM projects p JOIN deployments d ON d.id=p.active_id')).flatMap(x=>x.containers);
      stats=[];
      if(names.length){try{const out=await docker(['stats','--no-stream','--format','{{json .}}',...names],{timeout:20000});stats=out.split('\n').filter(Boolean).map(x=>{const s=JSON.parse(x);return {name:s.Name,cpu:parseFloat(s.CPUPerc)||0,memory:memoryBytes(s.MemUsage.split('/')[0]),memoryPercent:parseFloat(s.MemPerc)||0};});}catch(e){console.error('Stats:',e.message);}}
    }
  }catch(e){console.error('Worker:',e.message);}finally{busy=false;}
}
// Reconcile the authoritative database routes on startup before accepting work.
for(let attempt=0;;attempt++){try{await switchRoute();break;}catch(e){if(attempt>=14)throw e;await new Promise(r=>setTimeout(r,2000));}}
// Clean interrupted candidate containers after restoring the active routes.
const interrupted=await rows("SELECT containers FROM deployments WHERE status='failed' AND id NOT IN (SELECT active_id FROM projects WHERE active_id IS NOT NULL) AND id NOT IN (SELECT previous_id FROM projects WHERE previous_id IS NOT NULL)");
for(const d of interrupted)await removeContainers(d.containers);
setInterval(cycle,2000);cycle();

function json(res,code,data){res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));}
async function body(req){let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>1024*1024)throw Error('Request too large');chunks.push(chunk);}return Buffer.concat(chunks);}
async function enqueue(id,trigger='manual'){return one('INSERT INTO deployments(project_id,trigger) VALUES($1,$2) RETURNING *',[id,trigger]);}
async function metrics(){const counts=await rows('SELECT status,count(*)::int AS count FROM deployments GROUP BY status');const a=await one('SELECT count(active_id)::int AS active,count(*) FILTER(WHERE healthy)::int AS healthy FROM projects');return '# TYPE deployops_active_projects gauge\ndeployops_active_projects '+a.active+'\n# TYPE deployops_healthy_projects gauge\ndeployops_healthy_projects '+a.healthy+'\n# TYPE deployops_deployments gauge\n'+['queued','building','starting','verifying','switching','success','failed'].map(s=>'deployops_deployments{status="'+s+'"} '+(counts.find(x=>x.status===s)?.count||0)).join('\n')+'\n'+stats.map(s=>'deployops_container_cpu_percent{container="'+s.name+'"} '+s.cpu+'\ndeployops_container_memory_bytes{container="'+s.name+'"} '+s.memory).join('\n')+'\n';}
const root=resolve('dist');
http.createServer(async(req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname, method=req.method;
  try{
    if(path==='/healthz'){await query('SELECT 1');return json(res,200,{ok:true});}
    if(path==='/metrics'){res.writeHead(200,{'Content-Type':'text/plain; version=0.0.4'});return res.end(await metrics());}
    if(path==='/api/webhook'&&method==='POST'){
      const raw=await body(req);if(!validWebhook(raw,req.headers['x-hub-signature-256'],env.WEBHOOK_SECRET))return json(res,401,{error:'Invalid signature'});
      if(req.headers['x-github-event']!=='push')return json(res,200,{ignored:true});
      const v=JSON.parse(raw),delivery=req.headers['x-github-delivery'];if(!delivery||!v.repository?.html_url)return json(res,400,{error:'Missing delivery or repository'});
      if(v.deleted)return json(res,200,{ignored:true});
      const client=await db.connect();let queued=0;try{await client.query('BEGIN');const result=await client.query('INSERT INTO deliveries(id) VALUES($1) ON CONFLICT DO NOTHING RETURNING id',[delivery]);if(result.rowCount){const matches=await client.query('SELECT id FROM projects WHERE repo=$1 AND $2=\'refs/heads/\'||branch',[v.repository.html_url.toLowerCase(),v.ref]);for(const p of matches.rows){await client.query("INSERT INTO deployments(project_id,trigger) VALUES($1,'github')",[p.id]);queued++;}}await client.query('COMMIT');}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}return json(res,202,{queued});
    }
    if(path.startsWith('/api/')){
      if(!equal(req.headers.authorization||'','Bearer '+env.ADMIN_TOKEN))return json(res,401,{error:'Invalid admin token'});
      if(method==='GET'&&path==='/api/overview')return json(res,200,{projects:await rows('SELECT * FROM projects ORDER BY id DESC'),deployments:await rows('SELECT d.*,p.slug FROM deployments d JOIN projects p ON p.id=d.project_id ORDER BY d.id DESC LIMIT 100'),stats,workerBusy:busy});
      if(method==='POST'&&path==='/api/projects'){
        const p=projectInput(JSON.parse(await body(req)));
        return json(res,201,await one('INSERT INTO projects(slug,repo,branch,port,replicas,health) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',Object.values(p)));
      }
      const match=path.match(/^\/api\/projects\/(\d+)\/(deploy|rollback|secrets)$/);
      if(match){const id=Number(match[1]),p=await one('SELECT * FROM projects WHERE id=$1',[id]);if(!p)return json(res,404,{error:'Project not found'});
        if(method==='POST'&&match[2]==='deploy')return json(res,202,await enqueue(id));
        if(method==='POST'&&match[2]==='rollback'){
          if(busy)return json(res,409,{error:'Worker is busy; retry shortly.'});busy=true;try{await rollback(p);return json(res,200,{ok:true});}finally{busy=false;}
        }
        if(match[2]==='secrets'&&method==='GET')return json(res,200,await rows('SELECT name FROM secrets WHERE project_id=$1 ORDER BY name',[id]));
        if(match[2]==='secrets'&&method==='POST'){
          const {name,value}=JSON.parse(await body(req));
          if(typeof name!=='string'||!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)||typeof value!=='string'||value.length>8192||/[\r\n\u0000]/.test(value))return json(res,400,{error:'Use a valid environment name and single-line value.'});
          await query('INSERT INTO secrets(project_id,name,ciphertext) VALUES($1,$2,$3) ON CONFLICT(project_id,name) DO UPDATE SET ciphertext=excluded.ciphertext',[id,name,encrypt(value,env.SECRETS_KEY)]);return json(res,200,{ok:true});
        }
        if(match[2]==='secrets'&&method==='DELETE'){const {name}=JSON.parse(await body(req));await query('DELETE FROM secrets WHERE project_id=$1 AND name=$2',[id,name]);return json(res,200,{ok:true});}
      }
      const logs=path.match(/^\/api\/deployments\/(\d+)\/logs$/);
      if(logs&&method==='GET')return json(res,200,await rows('SELECT id,message,created_at FROM logs WHERE deployment_id=$1 ORDER BY id DESC LIMIT 1000',[Number(logs[1])]).then(x=>x.reverse()));
      return json(res,404,{error:'Not found'});
    }
    if(method!=='GET')return json(res,405,{error:'Method not allowed'});
    const asset=resolve(root,'.'+path);const file=path==='/'?join(root,'index.html'):asset;if(!file.startsWith(root+'/'))return json(res,404,{error:'Not found'});
    const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png'};
    const data=await readFile(file).catch(()=>null);if(!data)return json(res,404,{error:'Not found'});
    res.writeHead(200,{'Content-Type':types[extname(file)]||'application/octet-stream','X-Content-Type-Options':'nosniff'});res.end(data);
  }catch(e){console.error(e.message);json(res,400,{error:e.code==='23505'?'Project slug already exists.':e.message.slice(0,500)});}
}).listen(3000,'0.0.0.0',()=>console.log('DeployOps listening on :3000'));
