import {createCipheriv,createDecipheriv,randomBytes,createHmac,timingSafeEqual} from 'node:crypto';
export function projectInput(v) {
  const slug=String(v.slug||'').trim().toLowerCase();
  if(!/^[a-z][a-z0-9-]{1,39}$/.test(slug)||slug.endsWith('-'))throw Error('Project slug must be 2–40 lowercase letters, numbers or hyphens.');
  const match=String(v.repo||'').trim().match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if(!match||match.slice(1).some(x=>x==='.'||x==='..'))throw Error('Use a public HTTPS GitHub repository URL.');
  const branch=String(v.branch||'main');
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,100}$/.test(branch)||branch.includes('..')||branch.endsWith('.lock')||branch.endsWith('/')||branch.includes('//'))throw Error('Invalid branch.');
  const port=Number(v.port||3000), replicas=Number(v.replicas||2),health=String(v.health||'/health');
  if(!Number.isInteger(port)||port<1||port>65535||![1,2,3].includes(replicas)||!/^\/[a-zA-Z0-9/_-]*$/.test(health))throw Error('Invalid port, replicas or health path.');
  return {slug,repo:'https://github.com/'+match[1].toLowerCase()+'/'+match[2].toLowerCase(),branch,port,replicas,health};
}
export function encrypt(value,key){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',Buffer.from(key,'hex'),iv);const ciphertext=Buffer.concat([c.update(value,'utf8'),c.final()]);return [iv,c.getAuthTag(),ciphertext].map(x=>x.toString('hex')).join(':');}
export function decrypt(value,key){const [iv,tag,data]=value.split(':').map(x=>Buffer.from(x,'hex'));const d=createDecipheriv('aes-256-gcm',Buffer.from(key,'hex'),iv);d.setAuthTag(tag);return Buffer.concat([d.update(data),d.final()]).toString('utf8');}
export function equal(a,b){const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&timingSafeEqual(x,y);}
export function validWebhook(raw,signature,secret){return equal('sha256='+createHmac('sha256',secret).update(raw).digest('hex'),signature||'');}
export function containerNames(slug,id,replicas){return Array.from({length:replicas},(_,i)=>'dop-'+slug+'-'+id+'-'+(i+1));}
export function nginxConfig(routes){return routes.map(({slug,containers,port})=>`upstream app_${slug.replaceAll('-','_')} {
  ${containers.map(n=>'server '+n+':'+port+' max_fails=2 fail_timeout=5s;').join('\n  ')}
}
server {
  listen 80;
  server_name ${slug}.localhost;
  location / {
    proxy_pass http://app_${slug.replaceAll('-','_')};
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_connect_timeout 5s;
  }
}`).join('\n');}
export function memoryBytes(value){const m=String(value).trim().match(/^([\d.]+)\s*(B|KiB|MiB|GiB|TiB|kB|MB|GB|TB)$/i);if(!m)return 0;const unit=m[2].toLowerCase();const factor={b:1,kib:1024,mib:1024**2,gib:1024**3,tib:1024**4,kb:1000,mb:1000**2,gb:1000**3,tb:1000**4};return Number(m[1])*factor[unit];}
