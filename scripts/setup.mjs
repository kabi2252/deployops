import {randomBytes} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const random = () => randomBytes(32).toString('hex');
const values = ['POSTGRES_PASSWORD','ADMIN_TOKEN','WEBHOOK_SECRET','SECRETS_KEY','GRAFANA_PASSWORD'].map(k=>k+'='+random()).join('\n')+'\n';
try {writeFileSync(new URL('../.env',import.meta.url),values,{flag:'wx',mode:0o600}); console.log('Created .env. Keep it private. Run docker compose up --build -d.');}
catch(e){if(e.code==='EEXIST')console.log('.env already exists; not overwritten.');else throw e;}
