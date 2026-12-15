const assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs');
const server=http.createServer(require('../dist/landing/serve.cjs'));
server.listen(0,'127.0.0.1',async()=>{
 try{
 const origin='http://127.0.0.1:'+server.address().port;
 for(const p of ['/','/experts','/robots.txt','/sitemap.xml',...fs.readdirSync(__dirname+'/../dist/landing'+'/pse-public').map(s=>'/pse-public/'+s)]){
  const r=await fetch(origin+p);assert.equal(r.status,200);
  const bytes=Buffer.from(await r.arrayBuffer());assert.deepEqual(bytes,fs.readFileSync(__dirname+'/../dist/landing'+(p==='/'?'/index.html':p==='/experts'?'/experts.html':p)));
  if(p==='/'||p==='/experts'){
    const t=bytes.toString(),schema=JSON.parse(t.match(/application\/ld\+json">(.+?)<\/script>/)[1]);
    assert(schema['@graph'].some(x=>x['@type']==='FAQPage'&&x.mainEntity.length===5));
    assert(t.includes('rel="canonical" href="https://platformaekspertov.ru'+p+'"'));
    for(const m of t.matchAll(/(?:src|href)="(\/pse-public\/[^"]+)"/g))assert.equal((await fetch(origin+m[1])).status,200);
  }
 }
 for(const p of ['/expert','/pilot','/login','/register','/admin','/api','/customer/new-request','/serve.cjs','/pse-public/fake'])assert.equal((await fetch(origin+p)).status,404);
 for(const p of ['/experts/','/experts.html','/index.html'])assert.equal((await fetch(origin+p,{redirect:'manual'})).status,301);
 console.log('PUBLIC_TEST_OK');
 }catch(e){console.error(e.message.slice(0,160));process.exitCode=1}finally{server.close()}
});
