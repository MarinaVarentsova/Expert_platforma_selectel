const fs=require('node:fs'), crypto=require('node:crypto'), assert=require('node:assert/strict');
const path=require('node:path');
process.chdir(__dirname);
require('./build.cjs');
const base='https://platformaekspertov.ru', dest='../dist/landing';
fs.mkdirSync(dest+'/pse-public',{recursive:true});
const text=f=>fs.readFileSync(f,'utf8'), put=(f,c)=>fs.writeFileSync(dest+'/'+f,c);
const asset=(file,content)=>{
 const name='pse-public/'+path.parse(file).name+'-'+crypto.createHash('sha256').update(content).digest('hex').slice(0,12)+path.extname(file);
 put(name,content);return '/'+name;
};
const lookup={};
for(const f of fs.readdirSync('assets').filter(f=>/\.(webp|jpg|woff2)$/.test(f))){
 const bytes=fs.readFileSync('assets/'+f);
 lookup[bytes.toString('base64')]=asset(f,bytes);
}
const logo=base+lookup[fs.readFileSync('assets/logo-relief.webp').toString('base64')];
const dirs=JSON.parse(text('assets/directions.json').replace(/^\uFEFF/,''));
const txt=s=>s.replace(/<[^>]+>/g,'').replace(/&nbsp;/g,' ').replace(/\s+/g,' ').trim();
const meta=[
 ['index.html','/','Заказать экспертизу или рецензию | Палата судебных экспертов','Разместите заявку на экспертизу или рецензию заключения. Выберите направление и регион, сравните отклики сертифицированных экспертов по опыту, срокам и стоимости.'],
 ['experts.html','/experts','Сообщество судебных экспертов — заказы и коллеги | ПСЭ','Профессиональное сообщество Палаты судебных экспертов. Получайте предложения, передавайте заказы коллегам, ищите соисполнителей и рецензентов по всей России.']
];
for(const [file,url,title,desc] of meta){
 const isExpert=url!=='/', canonical=base+url;
 let html=text('dist/'+file).replace(/data:[\w/.-]+;base64,([A-Za-z0-9+/=]+)/g,(_,key)=>{assert(lookup[key]);return lookup[key]});
 const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
 const defs=script.slice(0,script.indexOf("document.querySelectorAll('[data-i]"))+script.slice(script.indexOf('const offers='),script.indexOf('const role='))+script.slice(script.indexOf('const glyphs='),script.indexOf('const norm='));
 const {icon,offers,glyphs}=new Function(defs+';return {icon,offers,glyphs}')();
 assert.equal(new Set(glyphs.map(icon)).size,dirs.length);
 html=html.replace(/<i data-i="(\w+)"><\/i>/g,(_,name)=>{assert(icon(name));return icon(name)})
  .replace('href="index.html"','href="/"').replace('href="experts.html"','href="/experts"')
  .replace('<div class="tasks" id="tasks"></div>','<div class="tasks" id="tasks">'+offers.expert.map(([pic,name,body],i)=>'<button class="task" data-open="expert'+i+'"><span class="row">'+icon(pic)+icon('ArrowUpRight')+'</span><strong>'+name+'</strong><span class="desc">'+body+'</span></button>').join('')+'</div>')
  .replace('<div class="areaList" id="areaList"></div>','<div class="areaList" id="areaList">'+dirs.map((name,i)=>'<button class="area" data-open="a'+i+'">'+icon(glyphs[i])+name+icon('ChevronRight')+'</button>').join('')+'</div>');
 const faq=[...html.matchAll(/<details><summary>(.*?)<\/summary><p>(.*?)<\/p>/g)].map(([,q,a])=>({'@type':'Question',name:txt(q),acceptedAnswer:{'@type':'Answer',text:txt(a)}}));
 assert.equal(faq.length,5);
 const org={'@id':base+'/#organization'},site={'@id':base+'/#site'},service={'@id':canonical+'#service'};
 const graph={'@context':'https://schema.org','@graph':[
  {...org,'@type':'Organization',name:'Палата судебных экспертов',alternateName:'ПСЭ',url:base+'/',logo},
  {...site,'@type':'WebSite',url:base+'/',name:'Площадка судебных экспертов',publisher:org,inLanguage:'ru-RU'},
  {'@type':'WebPage','@id':canonical+'#page',name:title,description:desc,url:canonical,inLanguage:'ru-RU',isPartOf:site,about:service,publisher:org,hasPart:{'@id':canonical+'#faq'}},
  {...service,'@type':'Service',name:isExpert?'Профессиональное сообщество судебных экспертов':'Подбор экспертов для проведения экспертизы и рецензирования заключений',provider:org,url:canonical,areaServed:{'@type':'Country',name:'Россия'},audience:{'@type':'Audience',audienceType:isExpert?'Сертифицированные эксперты':'Частные лица и организации'}},
  {'@type':'FAQPage','@id':canonical+'#faq',url:canonical+'#faq',inLanguage:'ru-RU',mainEntity:faq},
  ...(!isExpert?[{'@type':'ItemList',name:'Виды экспертиз',numberOfItems:dirs.length,itemListElement:dirs.map((name,i)=>({'@type':'ListItem',position:i+1,name}))}]:[])
 ]};
 const js=asset('landing.js',"(function(){const old={'#platform':'/#top','#customers':'/#options','#experts':'/experts','#palata-org':'/experts#about'};if(location.pathname==='/'&&Object.hasOwn(old,location.hash))location.replace(old[location.hash]);})();\n"+script);
 html=html.replace(/<style>([\s\S]*?)<\/style>/,(_,css)=>'<link rel="stylesheet" href="'+asset('landing.css',css)+'">')
 .replace(/<script>[\s\S]*?<\/script>/,'<script src="'+js+'" defer></script>')
 .replace(/<meta name="robots"[^>]+>\s*<title>.*?<\/title>/,
 '<title>'+title+'</title>\n<meta name="description" content="'+desc+'">\n<meta name="robots" content="index,follow,max-image-preview:large">\n<link rel="canonical" href="'+canonical+'">\n'+
 Object.entries({'og:title':title,'og:description':desc,'og:type':'website','og:site_name':'Палата судебных экспертов','og:url':canonical,'og:locale':'ru_RU','og:image':logo,'og:image:alt':'Палата судебных экспертов'}).map(([k,v])=>'<meta property="'+k+'" content="'+v+'">').join('\n')+
 '\n<meta name="twitter:card" content="summary">\n<script type="application/ld+json">'+JSON.stringify(graph).replaceAll('<','\\u003c')+'</script>')
 .replace('<main>', '<main><noscript><p class="frame">Для работы с заявками включите JavaScript. <a href="/register'+(isExpert?'?role=expert':'')+'">Регистрация</a> · <a href="/login">Вход</a></p></noscript>');
 assert(!/noindex|localhost|127\.0\.0\.1|\.html"|data:image|undefined/.test(html));
 assert.equal((html.match(/<h1>/g)||[]).length,1);
 assert.equal((html.match(/\.pdf"/g)||[]).length,process.env.PSE_ANALYTICS_ENABLED==='1'?5:4);
 if(!isExpert)assert(dirs.every(d=>html.includes(d)));
 put(file,html);
}
put('robots.txt','User-agent: *\nAllow: /\nAllow: /experts\nAllow: /stroitelnaya-ekspertiza/\n'+['/admin','/customer','/expert$','/expert/','/expert?','/pilot','/api/','/requests/','/login','/register','/forgot-password','/reset-password','/auth/'].map(p=>'Disallow: '+p).join('\n')+'\n\nSitemap: '+base+'/sitemap.xml\n');
put('sitemap.xml','<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'+['/','/experts','/stroitelnaya-ekspertiza/'].map(p=>'  <url><loc>'+base+p+'</loc></url>').join('\n')+'\n</urlset>\n');

fs.copyFileSync('serve.cjs',dest+'/serve.cjs');
