import http from 'node:http';
const revision=process.env.REVISION||'v1';
http.createServer((req,res)=>{
  if(req.url==='/health'){res.writeHead(process.env.FAIL_READY==='true'?503:200,{'Content-Type':'application/json'});return res.end(JSON.stringify({ready:process.env.FAIL_READY!=='true'}));}
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end('<!doctype html><html><title>DeployOps sample</title><body style="font-family:system-ui;background:#111827;color:#a7f3d0;padding:50px"><h1>DeployOps · Sample service</h1><p>Release: '+revision.replace(/[^a-zA-Z0-9_.-]/g,'')+'</p><p>Container: '+process.env.HOSTNAME+'</p></body></html>');
}).listen(3000,'0.0.0.0');
