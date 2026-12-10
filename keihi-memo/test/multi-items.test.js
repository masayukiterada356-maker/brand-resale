const {chromium,devices}=require('playwright');const http=require('http');const fs=require('fs');const path=require('path');
const root=process.argv[2],out=process.argv[3];
const srv=http.createServer((q,r)=>{let f=path.join(root,q.url.split('?')[0]);if(f.endsWith('/'))f+='index.html';fs.readFile(f,(e,d)=>{if(e){r.writeHead(404);return r.end();}r.writeHead(200,{'content-type':f.endsWith('.html')?'text/html; charset=utf-8':''});r.end(d);});}).listen(8126);
(async()=>{const b=await chromium.launch();const c=await b.newContext({...devices['iPhone 13']});
await c.addInitScript(()=>{Object.defineProperty(navigator,'standalone',{get:()=>true});});
const p=await c.newPage();const errs=[];p.on('pageerror',e=>errs.push(e.message));p.on('dialog',d=>d.accept());
// 旧版で1件記録
await p.goto('http://localhost:8126/old.html');await p.waitForTimeout(400);
await p.click('#fromChips >> text=鳴海駅');await p.click('#toChips >> text=名古屋駅');await p.fill('#amt','290');await p.click('#saveBtn');await p.waitForTimeout(400);
// 新版
await p.goto('http://localhost:8126/');await p.waitForTimeout(600);
console.log('migrated', await p.evaluate(()=>items.map(r=>r.lines?.length+':'+recTotal(r))));
// 明細1: 新幹線 名古屋→東京
await p.click('#catBtns >> text=電車代');await p.click('#modeSeg >> text=新幹線');
await p.click('#fromChips >> text=名古屋駅');await p.click('#toChips >> text=東京駅');await p.fill('#amt','11300');await p.fill('#date','2026-12-08');
await p.click('#addLineBtn');await p.waitForTimeout(200);
// 明細2: 在来線 東京→大崎
await p.click('#modeSeg >> text=在来線');await p.click('#fromChips >> text=東京駅');await p.click('#toChips >> text=大崎駅');await p.fill('#amt','210');await p.fill('#date','2026-12-08');await p.click('#addLineBtn');
// 明細3: 宿泊
await p.click('#catBtns >> text=宿泊代');await p.fill('#hotel','東横イン品川');await p.dispatchEvent('#hotel','input');await p.fill('#date','2026-12-08');await p.dispatchEvent('#date','change');await p.click('#nightPlus');await p.fill('#amt','19600');await p.click('#addLineBtn');
// 帰り
await p.click('[data-ret="0"]');await p.fill('#date','2026-12-10');
console.log('ret editor', await p.evaluate(()=>[ed.from,ed.to,ed.mode,$("#amt").value].join(',')));
// 写真6枚 → 5枚
const img=fs.readFileSync(root+'/icon-512.png');const files=[...Array(6)].map((_,i)=>({name:`r${i}.png`,mimeType:'image/png',buffer:img}));
await p.setInputFiles('#photoIn',files);await p.waitForTimeout(800);
console.log('photos',await p.evaluate(()=>draft.photos.length));
await p.fill('#memo','東京出張');await p.waitForTimeout(700);console.log('after fill',await p.evaluate(async()=>(await DB.get('draft'))?.memo));
console.log('saveBtn', await p.textContent('#saveBtn'));
await p.screenshot({path:out+'/9-draft.png',fullPage:true});
// reload restore draft
console.log('memo before',await p.inputValue('#memo'), await p.evaluate(async()=>(await DB.get('draft'))?.memo));await p.reload();await p.waitForTimeout(800);console.log('restored',await p.evaluate(()=>draft.lines.length+'/'+draft.photos.length+'/'+$("#memo").value));
await p.click('#modeSeg >> text=新幹線').catch(()=>{});
await p.click('#catBtns >> text=電車代');await p.click('#modeSeg >> text=新幹線');await p.click('#fromChips >> text=東京駅');await p.click('#toChips >> text=名古屋駅');
console.log('autofill', await p.inputValue('#amt'));await p.fill('#date','2026-12-10');
await p.click('#saveBtn');await p.waitForTimeout(500);
console.log('saved',await p.evaluate(()=>items.map(r=>r.lines.length+'件 '+recTotal(r)+' 期限'+recDeadline(r)+' 写真'+r.photos.length)));
await p.click('nav >> text=未精算');await p.waitForTimeout(300);await p.screenshot({path:out+'/10-todo.png'});
const id=await p.evaluate(()=>items.find(r=>r.lines.length>1).id);
await p.click(`.item[data-id="${id}"] .main`);await p.waitForTimeout(300);await p.screenshot({path:out+'/11-detail.png',fullPage:false});
console.log(await p.evaluate(()=>allText()));
// edit: add photo count preserved
await p.click('#dEdit');await p.waitForTimeout(300);console.log('edit draft',await p.evaluate(()=>draft.lines.length+'/'+draft.photos.length));
console.log('errors',errs);await b.close();srv.close();})();
