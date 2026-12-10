const {chromium,devices}=require('playwright');const http=require('http');const fs=require('fs');const path=require('path');
const root=process.argv[2];
const srv=http.createServer((q,r)=>{let f=path.join(root,q.url.split('?')[0]);if(f.endsWith('/'))f+='index.html';fs.readFile(f,(e,d)=>{if(e){r.writeHead(404);return r.end();}r.writeHead(200,{'content-type':f.endsWith('.html')?'text/html; charset=utf-8':''});r.end(d);});}).listen(8129);
(async()=>{const b=await chromium.launch();const c=await b.newContext({...devices['iPhone 13']});const p=await c.newPage();const errs=[];p.on('pageerror',e=>errs.push(e.message));
await p.goto('http://localhost:8129/');await p.waitForTimeout(500);
console.log('bar same version visible:',await p.isVisible('#updBar'));
await p.route(/check=/,r=>r.fulfill({status:200,contentType:'text/html',body:'const VERSION = "9.9.9";'}));
await p.evaluate(()=>checkUpdate());await p.waitForTimeout(300);console.log('bar new version visible:',await p.isVisible('#updBar'));
await p.click('#updBtn');await p.waitForTimeout(800);console.log('reloaded url',p.url());console.log('errors',errs);await b.close();srv.close();})();
