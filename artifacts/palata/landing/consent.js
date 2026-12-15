;(function () {
  'use strict';
  if (typeof document === 'undefined') return;
  const id = 115097394;
  const key = 'pse.analytics.choice';
  const version = 1;
  const age = 180 * 86400000;
  const panel = document.getElementById('pse-cookies');
  const settings = document.getElementById('pse-cookie-settings');
  if (!panel || !settings) return;
  const accept = document.getElementById('pse-allow');
  const decline = document.getElementById('pse-essential');
  const status = document.getElementById('pse-cookie-status');
  const publicPage = location.origin === 'https://platformaekspertov.ru' && ['/', '/experts'].includes(location.pathname);
  let started = false, fromSettings = false, timer;
  function read() {
    try {
      const p = JSON.parse(localStorage.getItem(key));
      if (p && p.version === version && typeof p.analytics === 'boolean' && Number.isFinite(p.at) &&
          p.at <= Date.now() && Date.now() - p.at < age) return p;
    } catch {}
    return null;
  }
  function purge() {
    try {
      for (const name of Object.keys(localStorage)) if (/^_ym[_0-9]/.test(name)) localStorage.removeItem(name);
    } catch {}
    try {
      for (const pair of document.cookie.split(';')) {
        const name = pair.split('=')[0].trim();
        if (/^_ym[\w-]+$/.test(name)) {
          for (const suffix of ['', '; Domain=platformaekspertov.ru'])
            document.cookie = name+'=; Max-Age=0; Path=/; SameSite=Lax'+suffix;
        }
      }
    } catch {}
  }
  function sync() {
    const choice = read();
    panel.hidden = !!choice;
    settings.setAttribute('aria-expanded', String(!panel.hidden));
    clearTimeout(timer);
    if (choice) timer = setTimeout(sync, Math.min(2147483647, age + choice.at - Date.now()));
    if (!choice?.analytics) {
      window['disableYaCounter'+id] = true;
      if (started && window.ym) window.ym(id,'destruct');
      purge();
      if (started) location.reload();
      return;
    }
    if (!publicPage || started) return;
    started = true;
    window['disableYaCounter'+id] = false;
    const tag = document.createElement('script');
    tag.src = 'https://mc.yandex.ru/metrika/tag.js';
    tag.referrerPolicy = 'no-referrer';
    tag.async = true;
    tag.onload = function () {
      if (!read()?.analytics || typeof window.ym !== 'function') return;
      const url = location.origin + location.pathname;
      window.ym(id,'init',{defer:true, url, referrer:'', clickmap:false, trackLinks:false, accurateTrackBounce:false, webvisor:false, trackHash:false});
      window.ym(id,'hit',url,{title:document.title,referer:''});
    };
    // The official loader expects an event queue to be present before tag.js.
    window.ym = window.ym || function(){ (window.ym.a=window.ym.a||[]).push(arguments) };
    window.ym.l=Date.now();
    document.head.appendChild(tag);
  }
  function choose(analytics) {
    try {
      localStorage.setItem(key,JSON.stringify({version,analytics,at:Date.now()}));
      if (read()?.analytics !== analytics) throw Error('storage');
    } catch {
      window['disableYaCounter'+id]=true;
      if (started && window.ym) window.ym(id,'destruct');
      try { localStorage.removeItem(key) } catch {}
      purge();
      status.textContent='Браузер не сохранил выбор. Аналитика отключена на этой странице.';
      accept.hidden=decline.hidden=true;
      document.getElementById('pse-cookie-close').hidden=false;
      return;
    }
    sync();
    if (fromSettings) settings.focus({preventScroll:true});
  }
  settings.onclick=()=>{
    fromSettings=true;
    panel.hidden=false;
    settings.setAttribute('aria-expanded','true');
    if (!accept.hidden) {
      const saved=read();
      status.textContent=saved ? (saved.analytics?'Сейчас аналитика разрешена.':'Сейчас используются только необходимые cookies.') : '';
      decline.focus({preventScroll:true});
    }
  };
  document.getElementById('pse-cookie-close').onclick=()=>{panel.hidden=true;settings.setAttribute('aria-expanded','false')};
  decline.onclick=()=>choose(false);
  accept.onclick=()=>choose(true);
  window.addEventListener('storage',e=>{ if(!e.key || e.key===key) sync() });
  window.addEventListener('pageshow',e=>{ if(e.persisted) sync() });
  sync();
})();
