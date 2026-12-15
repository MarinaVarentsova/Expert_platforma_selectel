import { buildPilotInvite } from "./live-template.js";
export async function sendUni(to,{subject,html},env=process.env,request=fetch){
 const {UNISENDER_API_KEY:api_key,UNISENDER_FROM_EMAIL:sender_email,UNISENDER_FROM_NAME:sender_name,UNISENDER_LIST_ID:list_id}=env;
 if(!api_key||!sender_email||!list_id||!to)throw Error("mail configuration missing");
 const body=new URLSearchParams({email:to,subject,body:html,api_key,sender_email,sender_name:sender_name||"Площадка судебных экспертов",list_id,lang:"ru",track_read:"0",track_links:"0",error_checking:"1"});
 const r=await request("https://api.unisender.com/ru/api/sendEmail?format=json",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:body.toString(),redirect:"error",signal:AbortSignal.timeout(14000)});
 const data=await r.json(), result=Array.isArray(data.result)?data.result[0]:data.result;
 if(!r.ok||data.error||result?.errors?.length||!(result?.id||result?.email_id))throw Object.assign(Error("UniSender rejected email"),{statusCode:r.ok?502:r.status});
}
export function sendAlert({email,alert,topic},env,request){
 return sendUni(email,buildPilotInvite("https://platformaekspertov.ru",alert,topic),env,request);
}
