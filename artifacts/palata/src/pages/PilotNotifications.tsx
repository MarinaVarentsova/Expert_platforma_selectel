import {useEffect,useState} from "react";
import {Mail} from "lucide-react";
import {call} from "@/components/PseBell";

const labels:Record<string,string>={
  invite:"Личные предложения заказов",
  market:"Новые заказы по моему профилю",
  orders:"Отклики, согласование условий и ход работы",
  chat:"Новые сообщения по заказам",
  personal:"Личные сообщения ПСЭ",
  events:"Приглашения и изменения в расписании мероприятий",
  reminders:"Напоминания за час до начала мероприятия",
  news:"Новости сообщества",
};
export function Notifications({canOpen=true,email,finish,finishing,role}:{
  canOpen?:boolean;email?:string;role:string;owner:string;finishing?:boolean;finish?:(topics:string[])=>void;
}){
  const [chosen,set]=useState<string[]|null>(finish?["invite","market","orders","chat"]:null);
  const [message,say]=useState("");
  const [pending,wait]=useState(false);
  useEffect(()=>{
    if(finish || role!=="expert")return;
    let active=true;
    call<{emailTopics:string[]}>().then(r=>{if(active)set(r.emailTopics)}).catch(e=>{if(active)say(e.message)});
    return ()=>{active=false};
  },[role,!!finish]);
  async function save(){
    if(!chosen)return;
    if(finish)return finish(chosen);
    wait(true); say("");
    try{await call({action:"emailTopics",topics:chosen});say("Настройки сохранены");}
    catch(e){say((e as Error).message)}finally{wait(false)}
  }
  return <section>
    <h2><Mail size={20}/> Уведомления по электронной почте</h2>
    <p>Письма будут приходить на <strong style={{overflowWrap:"anywhere"}}>{email||"адрес, указанный при регистрации"}</strong>. Все сообщения останутся в личном кабинете.</p>
    {chosen && <fieldset disabled={pending||finishing}>
      {Object.entries(labels).map(([id,title],i)=><div key={id}>
        {i===0 && <h3>Заказы и переписка</h3>}
        {i===4 && <h3>Сообщество</h3>}
        <label><input type="checkbox" checked={chosen.includes(id)} onChange={e=>{
          set(e.target.checked?[...chosen,id]:chosen.filter(t=>t!==id));say("");
        }}/>{title}</label>
      </div>)}
      {!chosen.length && <p>Вы отключили письма. Проверяйте уведомления в личном кабинете.</p>}
      <button type="button" className="primary" onClick={save}>{finish?(canOpen?"Сохранить и перейти к заказам":"Сохранить и вернуться в профиль"):"Сохранить настройки"}</button>
    </fieldset>}
    <p role="status">{message}</p>
  </section>
}
