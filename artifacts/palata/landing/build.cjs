const fs=require('fs'),path=require('path'),req=require('module').createRequire(path.resolve(__dirname,'../package.json'));
const {renderToStaticMarkup:render}=req('react-dom/server'),{createElement:h}=req('react'),svg=req('lucide-react');
const icons=Object.fromEntries('LogIn Menu BadgeCheck ArrowDown Search X ArrowRight ArrowLeft ArrowUpRight Presentation Video PenLine LibraryBig ArrowUp MessagesSquare BriefcaseBusiness Send UsersRound FileCheck2 FileSearch Building2 ListChecks Car PenTool Languages ChartNoAxesCombined Laptop ChartPie Map Stethoscope FileText ChevronRight ChevronUp ChevronDown Star CircleUserRound UserRound MapPin Clock3'.split(' ').map(name=>[name,render(h(svg[name],{'aria-hidden':true}))]));
const read=name=>fs.readFileSync(name,'utf8');
const dirs=JSON.parse(read('assets/directions.json').replace(/^\uFEFF/,''));
const analytics=process.env.PSE_ANALYTICS_ENABLED==='1';
const js=(analytics?read('consent.js'):'')+'\n'+read('home.js').replace('/*ICONS*/{}',()=>JSON.stringify(icons)).replace('/*AREAS*/[]',()=>JSON.stringify(dirs));
new Function(js);
const data=url=>'data:'+({'woff2':'font/woff2',jpg:'image/jpeg',png:'image/png',webp:'image/webp'}[url.split('.').pop()])+';base64,'+fs.readFileSync(url).toString('base64');
const css=read('home.css').replace(/assets\/[\w.-]+\.woff2/g,data);
const template=read('index.html');
const html=(analytics ? template : template.replace(/<aside id="pse-cookies"[\s\S]*?<\/aside>/,'').replace(/<button [^>]*id="pse-cookie-settings"[^>]*>.*?<\/button>/,'')).replace('<link rel="stylesheet" href="home.css">',()=>'<style>'+css+'</style>').replace('<script src="home.js"></script>',()=>'<script>'+js+'</script>').replace(/assets\/[\w.-]+\.(jpg|png|webp)/g,data);
fs.mkdirSync('dist',{recursive:true});
for (const [page,file] of [['client','index.html'],['expert','experts.html']]) {
 const output=html.replace(/<!--(client|expert)-->([\s\S]*?)<!--\/\1-->/g,(_,type,content)=>type===page?content:'')
   .replace('{{page}}',page).replace(/{{(client|expert)}}/g,(_,type)=>type===page?'aria-current="page"':'');
 if(output.includes('{{') || output.includes('<!--expert-->') || output.includes('<!--client-->')) throw Error('Template error');
 fs.writeFileSync('dist/'+file,output);
 console.log(file,output.length);
}
