import {useState,useEffect} from "react";

async function key(email:string){
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(email.trim().toLowerCase()));
  return "pse-request-"+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,"0")).join("");
}
export async function rememberRequest(email:string){
  try {
    const kind=sessionStorage.getItem("palata-pilot-intent");
    if(kind && ["exam","review","corporate"].includes(kind))
      localStorage.setItem(await key(email),JSON.stringify({kind,expires:Date.now()+86400000}));
  } catch { /* Same-tab navigation still works without local storage. */ }
}
export async function takeRequest(email:string){
  try {
    const id=await key(email);
    const value=JSON.parse(localStorage.getItem(id)||"null");
    localStorage.removeItem(id);
    if(value?.expires>Date.now())return value.kind;
  } catch {}
  return null;
}
export function RegistrationHelp({email}:{email:string}){
  const [busy,setBusy]=useState(false);
  const [wait,setWait]=useState(0);
  const [message,say]=useState("");
  useEffect(()=>{
    if(!wait)return;
    const timer=setTimeout(()=>setWait(wait-1),1000);
    return ()=>clearTimeout(timer);
  },[wait]);
  async function resend(){
    if(wait||busy)return;
    setBusy(true);
    say("");
    try{
      const r=await fetch("/api/auth/resend-verification",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({project_code:"palata",email:email.trim().toLowerCase()}),signal:AbortSignal.timeout(25000)});
      if(r.status===429){
        setWait(Math.min(3600,Math.max(1,Number(r.headers.get("Retry-After"))||60)));
        say("Слишком много запросов. Попробуйте позже.");
      }else{
        if(!r.ok || !(await r.json()).success)throw Error();
        say("Если адрес ещё не подтверждён, проверьте почту и папку «Спам».");
        setWait(60);
      }
    }catch{say("Не удалось запросить письмо. Попробуйте позже или напишите в Палату на info@platformaekspertov.ru.");}
    finally{setBusy(false);}
  }
  return <div className="my-3 text-sm">
    <button type="button" disabled={busy||!!wait} className="font-semibold text-blue-800 underline disabled:opacity-60" onClick={resend}>
      {busy?"Отправляем…":wait?"Повторить через "+wait+" с":"Отправить письмо повторно"}
    </button>
    <p role="status">{message}</p>
  </div>;
}
