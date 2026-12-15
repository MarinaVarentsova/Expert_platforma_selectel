const vm=require('node:vm'), assert=require('node:assert/strict'), fs=require('node:fs');
function setup(path='/',origin='https://platformaekspertov.ru',denyStorage=false){
 const elements={},tags=[],calls=[],hooks={},store={palata_access_token:'synthetic'};
 const document={cookie:'_ym_uid=test',getElementById:id=>elements[id]??={hidden:false,setAttribute(){},focus(){}},createElement:()=>({}),head:{appendChild:t=>tags.push(t)}};
 const storage={getItem:k=>store[k]??null,setItem(k,v){if(denyStorage)throw Error('blocked');store[k]=v},removeItem(k){delete store[k]}};
 const window={ym:(...args)=>calls.push(args), addEventListener:(n,cb)=>hooks[n]=cb};
 const location={pathname:path,origin,search:'?private=secret',hash:'#secret',reload(){calls.push('reload')}};
 const run=()=>vm.runInNewContext(fs.readFileSync(__dirname+'/consent.js','utf8'),{document,window,location,localStorage:storage,setTimeout(){},clearTimeout(){}});
 run();
 const click=k=>elements['pse-'+k].onclick();
 return {elements,tags,calls,hooks,store,click,run};
}
for (const p of ['/','/experts']){
 const x=setup(p);assert.equal(x.tags.length,0);assert.equal(x.elements['pse-cookies'].hidden,false);
 x.click('essential');x.run();assert.equal(x.tags.length,0);assert.equal(x.elements['pse-cookies'].hidden,true);
 x.click('cookie-settings');x.click('allow');assert.equal(x.tags.length,1);x.tags[0].onload();
 assert.deepEqual(x.calls.map(a=>a[1]),['init','hit']);assert.equal(x.calls[1][2],'https://platformaekspertov.ru'+p);
 assert(!JSON.stringify(x.calls).includes('secret'));assert.equal(x.calls[0][2].webvisor,false);
 x.click('cookie-settings');x.click('essential');assert.equal(x.calls.at(-1),'reload');assert.equal(x.store.palata_access_token,'synthetic');
 const cross=setup(p);cross.click('allow');delete cross.store['pse.analytics.choice'];cross.hooks.storage({key:null});cross.tags[0].onload();
 assert(!cross.calls.some(a=>a[1]==='hit'));
}
for (const path of ['/pilot','/login','/admin','/customer','/customer/new-request','/register','/auth/callback','/experts-private']){
 const x=setup(path);x.click('allow');assert.equal(x.tags.length,0);
}
for(const x of [setup('/','http://127.0.0.1:4296'),setup('/',undefined,true)]){x.click('allow');assert.equal(x.tags.length,0)}
console.log('CONSENT_TEST_OK')
