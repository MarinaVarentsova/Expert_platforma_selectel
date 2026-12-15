'use strict';
const fs=require('node:fs'), path=require('node:path'), z=require('node:zlib');
const fileTypes={html:'text/html; charset=utf-8',xml:'application/xml; charset=utf-8',txt:'text/plain; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',webp:'image/webp',jpg:'image/jpeg',woff2:'font/woff2'};
const files=new Map();
for(const name of ['index.html','experts.html','sitemap.xml','robots.txt',...fs.readdirSync(__dirname+'/pse-public').map(x=>'pse-public/'+x)]){
 const body=fs.readFileSync(path.join(__dirname,name)), type=fileTypes[name.split('.').pop()];
 if(!type)throw Error(name);
 const key=name==='index.html'?'/':name==='experts.html'?'/experts':'/'+name;
 files.set(key,{body,type,compressed:/^(text|application)/.test(type)?z.gzipSync(body):null});
}
const handler=(req,res,next)=>{
 const route=req.url.split('?')[0];
 if(next && (!['GET','HEAD'].includes(req.method) || (!files.has(route) && !['/index.html','/experts.html','/experts/'].includes(route) && !route.startsWith('/pse-public/')))) return next();
 res.setHeader('X-Content-Type-Options','nosniff');
 res.setHeader('Referrer-Policy','no-referrer');
 res.setHeader('X-Frame-Options','SAMEORIGIN');
 const permitStats=files.get('/').body.includes('id="pse-cookies"');
 res.setHeader('Content-Security-Policy',permitStats ? "default-src 'none'; img-src 'self' data: https://mc.yandex.ru; script-src 'self' https://mc.yandex.ru/metrika/tag.js; connect-src 'self' https://mc.yandex.ru; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'" : "default-src 'none'; img-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'");
 res.setHeader('Cache-Control','no-cache');
 if(!['GET','HEAD'].includes(req.method))return res.writeHead(405).end();
 const key=req.url.split('?')[0];
 if(['/index.html','/experts.html','/experts/'].includes(key)){
   return res.writeHead(301,{Location:(key==='/index.html'?'/':'/experts')+req.url.slice(key.length)}).end();
 }
 const f=files.get(key);
 if(!f)return res.writeHead(404).end();
 res.setHeader('Content-Type',f.type);
 if(key.startsWith('/pse-public/'))res.setHeader('Cache-Control','public, max-age=31536000, immutable');
 let data=f.body;
 if(f.compressed){
   res.setHeader('Vary','Accept-Encoding');
   if(/\bgzip\b/.test(req.headers['accept-encoding']||'')){data=f.compressed;res.setHeader('Content-Encoding','gzip')}
 }
 res.setHeader('Content-Length',data.length);
 res.end(req.method==='HEAD'?undefined:data);
};

module.exports=handler;
