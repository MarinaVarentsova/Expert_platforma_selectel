const $=id=>document.getElementById(id);
const icons=/*ICONS*/{};
const areas=/*AREAS*/[];
const site='https://platformaekspertov.ru';
const sheets={
 discipline:['Target','Leaves','Caution','Microscope','DNA','Flame','Soil','Brain','Footprint','Earth','Flask','Barcode','Paw','HardHat','Shield','Electricity'],
 work:['BriefcaseBusiness','Send','UsersRound','FileCheck2'],
 community:['Presentation','Video','PenLine','LibraryBig','MessagesSquare','Clock3','Car','Building2','Laptop','Stethoscope','ChartPie','Map','ChartNoAxesCombined','FileText','FileSearch','Star']
};
const icon=name=>{
 if(name==='BadgeCheck')return '<span class="dim dim-medal" aria-hidden="true"></span>';
 const k=({PenTool:'PenLine',Languages:'MessagesSquare',ListChecks:'Clock3'})[name]||name;
 for(const [sheet,names] of Object.entries(sheets)){
  const i=names.indexOf(k);
  if(i===-1)continue;
  const n=Math.sqrt(names.length),pct=100/(n-1);
  return '<span class="dim dim-'+sheet+'" aria-hidden="true" style="background-position:'+((i%n)*pct)+'% '+(Math.floor(i/n)*pct)+'%"></span>';
 }
 return icons[name]||'';
};
document.querySelectorAll('[data-i]').forEach(el=>el.outerHTML=icon(el.dataset.i));
const offers={
 expert:[
  ['BriefcaseBusiness','Получать заказы','Откликайтесь на заявки заказчиков, ПСЭ и коллег по своей специальности.','Укажите направления и регионы работы. Отмечайте интересные заказы и предлагайте свои сроки и стоимость. Настройте письма, чтобы узнавать о новых предложениях.','Владелец автомобиля хочет выяснить, почему после ремонта снова вышла из строя коробка передач. Автотехнический эксперт может предложить осмотр.'],
  ['Send','Передать заказ','Предложите работу конкретному коллеге или разместите её для откликов.','Если задача вне вашей специализации или вы заняты, опишите её без персональных данных. Обсудите с коллегой условия и согласуйте передачу.','К вам обратились за обследованием 11 жилых домов, а вы специализируетесь на оценке недвижимости. Передайте запрос эксперту по обследованию зданий.'],
  ['UsersRound','Найти соисполнителя','Соберите команду специалистов для комплексной экспертизы.','Выберите коллегу в каталоге по специализации и опыту. В чате определите, какую часть исследования возьмёт каждый, и согласуйте сроки.','Для анализа причин пожара может понадобиться специалист по электротехнике. Его можно пригласить к совместной работе.'],
  ['FileCheck2','Работать с рецензиями','Закажите проверку заключения или предложите свои услуги рецензента.','Чтобы получать предложения, отметьте в анкете готовность выполнять рецензии. Чтобы заказать рецензию, укажите предмет исследования и вопросы к заключению.','В отчёте об оценке не объяснён выбор объектов для сравнения. Рецензент проверит, как этот выбор повлиял на выводы.']
 ],
};
const role=document.body.dataset.page;
let expanded=false, sampleIndex=0;
const menu=document.querySelector('.toggle');
function menuState(on){$('nav').classList.toggle('open',on);menu.setAttribute('aria-expanded',on);menu.innerHTML=icon(on?'X':'Menu')}
menu.onclick=()=>menuState(!$('nav').classList.contains('open'));
document.addEventListener('keydown',e=>{if(e.key==='Escape')menuState(false)});
if(role==='expert'){
 $('tasks').innerHTML=offers.expert.map(([pic,title,body],i)=>'<button class="task" data-open="expert'+i+'"><span class="row">'+icon(pic)+icon('ArrowUpRight')+'</span><strong>'+title+'</strong><span class="desc">'+body+'</span></button>').join('');
}
if(role==='client'){
const synonyms=['дтп машина автомобиль повреждения ремонт авто транспорт коробка передач','', 'растения кровь','', 'прочее другое','границы участок земля кадастр','лаборатория анализ','цифровые данные ноутбук телефон компьютер файлы','голос запись видео аудио фонограмма','текст речь публикация слова оскорбление','днк родство отцовство','оценка стоимость имущество недвижимость ущерб','патент изобретение','пожар возгорание','','лицо фотография','грунт почва','подпись почерк рукопись договор','психология','дом стройка ремонт квартира залив трещина здание строительство','здоровье медицина травма','качество товара дефект брак','следы','деньги финансы экономика бухгалтерия расчеты','природа экология загрязнение','материалы химия состав','маркировка','растения животные','безопасность труд производство','','электрика проводка замыкание'];
const featured=[0,17,9,23,7,19,20,11,5];
// Indexed by the same direction IDs as featured and synonyms.
const glyphs=[
 'Car','Target','Leaves','Caution','FileText','Map','Microscope','Laptop',
 'Video','MessagesSquare','DNA','ChartPie','BadgeCheck','Flame','LibraryBig',
 'FileSearch','Soil','PenLine','Brain','Building2','Stethoscope','BriefcaseBusiness',
 'Footprint','ChartNoAxesCombined','Earth','Flask','Barcode','Paw','HardHat','Shield','Electricity'
];
const norm=v=>v.toLowerCase().replace(/ё/g,'е').replace(/[^а-яa-z0-9]+/g,' ').trim();
function filter(){
 const q=norm($('search').value);
 const subset=areas.map((_,i)=>i).filter(i=>q.split(' ').every(s=>norm(areas[i]+' '+synonyms[i]).includes(s)));
 const visible=q||expanded?subset:featured;
 $('areaList').innerHTML=visible.map(i=>'<button class="area" data-open="a'+i+'">'+icon(glyphs[i]||'FileText')+areas[i]+icon('ChevronRight')+'</button>').join('');
 $('clear').hidden=!$('search').value;
 $('matches').textContent=q?(visible.length?'Найдено направлений — '+visible.length:'Нет точных совпадений. Попробуйте другое слово или выберите «Другие экспертизы».'):'';
 $('allAreas').hidden=!!q&&visible.length>0;
 $('allAreas').innerHTML=q?'Другие экспертизы '+icon('ArrowRight'):expanded?'Свернуть список '+icon('ChevronUp'):'Все направления ('+areas.length+') '+icon('ChevronDown');
}
$('search').oninput=filter;$('clear').onclick=()=>{$('search').value='';filter();$('search').focus()};
$('allAreas').onclick=()=>{if(norm($('search').value))return show('a4');expanded=!expanded;filter();if(!expanded)$('areas').scrollIntoView()};filter();
}
if(role==='expert'){
const samples=[['024',19,'Казань','14 лет','4,9','Обследую несущие конструкции зданий, определяю причины деформаций и трещин. Готов к выездам.'],['075',7,'Новосибирск','9 лет','4,8','Исследование цифровых носителей. Готов к комплексным экспертизам.'],['108',0,'Москва','12 лет','5,0','Исследование причин неисправностей автомобилей. Выезжаю на осмотр.']];
function person(step){
 sampleIndex=(sampleIndex+step+samples.length)%samples.length;
 const [no,dir,city,years,score,desc]=samples[sampleIndex];
 $('person').innerHTML='<div class="row personHead">'+icon(['Building2','Laptop','Car'][sampleIndex])+'<span>Эксперт №&nbsp;'+no+'</span><span class="rating">'+icon('Star')+score+'</span></div><h3>'+areas[dir]+'</h3><p>'+city+' · Стаж '+years+'</p><p>'+desc+'</p><button class="btn alt" data-open="sample">Как предложить работу '+icon('ArrowRight')+'</button>';
}
$('back').onclick=()=>person(-1);$('next').onclick=()=>person(1);person(0);
}
const dlg=document.querySelector('dialog');
const title=t=>'<h2 id="dialogTitle">'+t+'</h2>';
const nextLink=(t,path,cls='btn')=>'<a class="'+cls+'" href="'+site+path+'" rel="noopener" target="_blank">'+t+icon('ArrowUpRight')+'</a>';
const action=(t,key)=>'<button class="btn" data-open="'+key+'">'+t+icon('ArrowRight')+'</button>';
const signIn=nextLink('У меня уже есть аккаунт','/login','more');
function show(key){
 let html='';
 if(key==='customerJoin'){
  html=title('Регистрация заказчика')+'<p>На странице регистрации выберите «Заказчик». Укажите свои контактные данные и подтвердите почту. Сертификат эксперта не нужен.</p>'+nextLink('Перейти к регистрации','/register')+signIn;
 }else if(key==='expert'){
  html=title('Регистрация эксперта')+'<p>Подготовьте номер действующего сертификата Палаты судебных экспертов. Укажите ФИО как в реестре, телефон, почту и регионы работы.</p><div class="example"><strong>После подтверждения почты</strong><p>Заполните анкету эксперта, чтобы получать предложения и участвовать в жизни сообщества.</p></div>'+nextLink('Зарегистрироваться как эксперт','/register?role=expert');
 }else if(key==='invitation'){
  html=title('Предложить работу эксперту № 024')+'<div class="example"><strong>Пример личного предложения</strong><p>Здравствуйте! Собираю группу для обследования 11 жилых домов. Сможете провести осмотр несущих конструкций, зафиксировать дефекты и оценить их влияние на техническое состояние зданий? Предложите, пожалуйста, график выездов и стоимость вашей части работ.</p></div><p>В кабинете такое предложение увидит только выбранный коллега. Обсудите условия в чате. Контакты откроются, когда вы оба подтвердите сотрудничество.</p>'+action('Регистрация эксперта','expert')+signIn;
 }else if(key==='sample'){
  html=title('Предложить работу коллеге')+'<p>В личном кабинете откройте каталог коллег. Выберите профиль и нажмите «Предложить работу». Опишите задачу, регион и сроки. Коллега получит личное предложение.</p>'+nextLink('Войти в кабинет','/pilot')+action('Я новый эксперт','expert');
 }else if(/^a\d+$/.test(key)){
  const i=Number(key.slice(1));html=title(areas[i])+'<p>При создании заявки укажите направление, опишите объект и вопросы к эксперту. Если заключение уже готово и вы хотите его проверить, выберите рецензию.</p>'+nextLink('Заказать экспертизу','/customer/new-request')+nextLink('Заказать рецензию','/customer/new-request?kind=review','more');
 }else{
  const [,name,,what,example]=offers.expert[Number(key.slice(-1))];
  html=title(name)+'<p>'+what+'</p><div class="example"><strong>Пример задачи</strong><p>'+example+'</p></div>'+nextLink('Войти в кабинет эксперта','/pilot')+'<button class="more" data-open="expert">Регистрация эксперта '+icon('ArrowRight')+'</button>';
 }
 $('modal').innerHTML=html;
 if(!dlg.open)dlg.showModal();
 dlg.scrollTop=0;document.querySelector('.close').focus({preventScroll:true});
}
document.querySelector('.close').onclick=()=>dlg.close();
dlg.onclick=e=>{if(e.target===dlg)dlg.close()};
document.addEventListener('click',e=>{
 const b=e.target.closest('[data-open]');
 if(!e.target.closest('.toggle'))menuState(false);
 if(b)show(b.dataset.open);
});
