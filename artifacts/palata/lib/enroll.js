import {checkLimit,getClientIp} from "./palata-rate-limit.js";
const clean=v=>typeof v==="string"?v.trim().replace(/\s+/gu," "):"";
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const invalid="Проверьте ФИО, номер и срок действия сертификата ПСЭ. Если данные верны, обратитесь в ПСЭ.";
export async function findCertificate(db,value,name){
  const match=clean(value).toUpperCase().replace(/[№#\s]/gu,"").match(/^(?:PS|РS|ПС)?([0-9]{6})$/);
  if(!match||!clean(name)||name.length>240)return null;
  const {rows}=await db.query(`SELECT c.certificate_number,c.valid_to::text,c.specialty_code,
    ARRAY(SELECT DISTINCT d.id FROM palata_specialty_codes sc JOIN palata_expertise_directions d ON sc.expertise_direction_id=d.id
    WHERE d.is_active AND sc.is_active AND sc.code=ANY(regexp_split_to_array(trim(c.specialty_code),'[[:space:]]*[,;][[:space:]]*'))) dirs
    FROM palata_certificates c WHERE upper(regexp_replace(c.certificate_number,'[№#[:space:]]','','g')) IN ($1,'PS'||$1)
    AND lower(regexp_replace(trim(c.expert_full_name),'[[:space:]]+',' ','g'))=lower($2)
    AND c.is_active AND (now() AT TIME ZONE 'Europe/Moscow')::date BETWEEN c.valid_from AND c.valid_to
    ORDER BY c.valid_to DESC`,[match[1],clean(name)]);
  return rows.find(r=>r.dirs.length) || null;
}
export async function saveEnrollment(db,uid,b,certs){
  const fio=clean(b.full_name), email=clean(b.email).toLowerCase();
  await db.query("INSERT INTO palata_users(id,role,full_name,email,phone,is_active) VALUES($1,'expert',$2,$3,$4,true)",[uid,fio,email,clean(b.phone)]);
  await db.query(`INSERT INTO palata_expert_profiles(user_id,business_trip_ready,accepts_requests,palata_registry_verified,
    palata_registry_number,centrsudexpert_verified,centrsudexpert_registry_number,completed_orders_count)
    VALUES($1,$2,true,true,$3,false,$4,0)`,[uid,b.trip===true,certs[0].certificate_number,clean(b.sro)||null]);
  for(const cert of certs)await db.query(`INSERT INTO palata_expert_certificates
    (expert_id,certificate_number,status,cert_valid_to,cert_expert_name,cert_direction_ids)
    VALUES($1,$2,'verified',$3,$4,$5::uuid[])`,[uid,cert.certificate_number,cert.valid_to,fio,cert.dirs]);
  await db.query("INSERT INTO palata_expert_directions(expert_id,expertise_direction_id) SELECT $1,unnest($2::uuid[])",[uid,[...new Set(certs.flatMap(c=>c.dirs))]]);
  await db.query("INSERT INTO palata_expert_regions(expert_id,region_id) SELECT $1,unnest($2::uuid[])",[uid,[...new Set(b.regions)]]);
  if(!(await db.query("SELECT 1 FROM palata_pilot_eligible WHERE id=$1",[uid])).rowCount)throw Error("ineligible");
}
export function enroll(app,pool,url,requireAuth){
  app.use("/api/palata",async(req,res,next)=>{
    const path=req.path.toLowerCase().replace(/\/+$/,"");
    if(path==="/certificates")return res.status(410).json({success:false,rows:[]});
    if(req.method==="POST"){
      if(path.startsWith("/expert-register/") || (path==="/customer-register/create-user" && req.body?.role!=="customer"))return res.sendStatus(403);
      if(path==="/expert-profile"){
        const a=await requireAuth(req).catch(()=>null);
        if(!a?.ok || a.role!=="admin" && a.userId!==req.body?.user_id)return res.sendStatus(403);
      }
    }
    next();
  });
  app.post(["/api/palata/check-expert","/api/palata/enroll"],async(req,res)=>{
    res.set("Cache-Control","no-store");
    const b=req.body||{}, check=req.path.toLowerCase().replace(/\/+$/,"").endsWith("/check-expert");
    const fail=(message,status=400)=>res.status(status).json({success:false,message});
    if(!checkLimit("enroll:"+check+":"+getClientIp(req),check?60:12,60000).allowed)return fail("Повторите через минуту.",429);
    let db,registered=false;
    try{
      const full_name=clean(b.full_name),phone=clean(b.phone),email=clean(b.email).toLowerCase();
      if(check){
        const cert=await findCertificate(pool,b.number,full_name);
        return res.json({success:true,rows:cert?[{certificate_number:cert.certificate_number,expert_full_name:full_name,specialty_code:cert.specialty_code,valid_to:cert.valid_to,is_active:true}]:[]});
      }
      if(!Array.isArray(b.certs)||!b.certs.length||b.certs.length>30||!Array.isArray(b.regions)||!b.regions.length||b.regions.length>150||!b.regions.every(r=>uuid.test(r))
        ||!/^\+?[\d\s().-]+$/.test(phone)||!/^\d{10,15}$/.test(phone.replace(/\D/g,""))||phone.length>40||clean(b.sro).length>80
        ||!/^\S+@\S+\.\S+$/.test(email)||email.length>254||typeof b.password!=="string"||b.password.length<8||b.consent_personal_data!==true||b.consent_platform_rules!==true)
        return fail("Проверьте обязательные поля и согласия.");
      const certs=[];
      for(const no of b.certs){
        const c=await findCertificate(pool,no,full_name);
        if(!c)return fail(invalid);
        if(!certs.some(x=>x.certificate_number===c.certificate_number))certs.push(c);
      }
      if((await pool.query("SELECT id FROM palata_regions WHERE id=ANY($1::uuid[])",[b.regions])).rowCount!==new Set(b.regions).size)return fail("Проверьте регионы.");
      if((await pool.query("SELECT 1 FROM palata_users WHERE lower(email)=$1",[email])).rowCount)return fail("Этот адрес уже зарегистрирован. Войдите в кабинет.",409);
      const r=await fetch(url+"/api/auth/register",{method:"POST",headers:{"Content-Type":"application/json","X-Forwarded-For":getClientIp(req)},redirect:"error",signal:AbortSignal.timeout(25000),
        body:JSON.stringify({project_code:"palata",email,phone,full_name,password:b.password,consent_personal_data:true,consent_platform_rules:true,consent_marketing:b.consent_marketing===true})});
      const a=await r.json();
      if(!r.ok||!a.success||!uuid.test(a.user_id))return fail(r.status===409?"Адрес уже зарегистрирован. Войдите в кабинет.":r.status===502?"Не удалось отправить письмо. Попробуйте ещё раз.":"Не удалось зарегистрироваться. Проверьте адрес и пароль или войдите в кабинет.",r.ok?502:r.status);
      registered=true;
      db=await pool.connect();
      await db.query("BEGIN");
      await saveEnrollment(db,a.user_id,b,certs);
      await db.query("COMMIT");
      res.json({success:true});
    }catch(e){
      if(db)await db.query("ROLLBACK").catch(()=>{});
      console.error("[enroll]",registered?"profile":"registration",e.code||e.name);
      fail(registered?"Аккаунт создан. Подтвердите почту и обратитесь в ПСЭ для завершения регистрации.":"Сервис временно недоступен. Проверьте почту перед повторной попыткой.",503);
    }finally{db?.release()}
  });
}
