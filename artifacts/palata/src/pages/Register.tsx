import {RegistrationHelp,rememberRequest} from "./RegistrationHelp";
import { useState, useEffect } from "react";
import { Link, useLocation } from "wouter";
import { register as authRegister } from "@/lib/authClient";
import { runAllPendingMatching } from "@/lib/matching";
import {
  ChevronLeft, Building2, GraduationCap, Check,
  Eye, EyeOff, FileText, X,
} from "lucide-react";
import { RegionMultiSelect } from "@/components/RegionMultiSelect";
import { CertificateInputList } from "@/components/CertificateInputList";
import {
  verifyCertificate, mergeDirectionIds, normalizeCertNumber,
  type CertResult,
} from "@/lib/certificates";

type Role = "customer" | "expert";
type Step = "role" | "form" | "success";

const IS_DEV = import.meta.env.DEV;

function formatPhone(raw: string) {
  const value = raw.trim();
  if (!/^\+?[\d\s().-]*$/.test(value)) return null;
  const digits = value.replace(/\D/g, "");
  if (!digits) return value.startsWith("+") ? "+" : "";
  if (digits.length > 15) return null;
  // Retain explicit international prefixes, including +8xx.
  if (value.startsWith("+") && !digits.startsWith("7")) return "+" + digits;
  if (!/^[789]/.test(digits)) return digits;
  const local = digits.startsWith("9") ? digits : digits.slice(1);
  if (local.length > 10) return null;
  let result = "+7";
  if (local) result += " (" + local.slice(0, 3);
  if (local.length > 3) result += ") " + local.slice(3, 6);
  if (local.length > 6) result += "-" + local.slice(6, 8);
  if (local.length > 8) result += "-" + local.slice(8);
  return result;
}

function inputClass(extra = "") {
  return `w-full text-sm border border-slate-200 rounded-xl px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-[#0F4C9A]/30 focus:border-[#0F4C9A] bg-white ${extra}`;
}

function Label({ children, required }: { children: React.ReactNode; required?: boolean }) {
  return (
    <label className="block text-xs font-semibold text-slate-700 mb-1">
      {children}
      {required && <span className="text-red-500 ml-0.5">*</span>}
    </label>
  );
}

export default function Register() {
  const [, navigate] = useLocation();
  const expertLink = import.meta.env.VITE_PALATA_PILOT === "1" && new URLSearchParams(window.location.search).get("role") === "expert";
  const [step, setStep] = useState<Step>(expertLink || (import.meta.env.VITE_PALATA_PILOT === "1" && new URLSearchParams(window.location.search).get("role")==="customer") ? "form" : "role");
  const [role, setRole] = useState<Role>(expertLink ? "expert" : "customer");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPwd, setShowPwd] = useState(false);

  const [fullName, setFullName]           = useState("");
  const [email, setEmail]                 = useState("");
  const [password, setPassword]           = useState("");
  const [confirmPwd, setConfirmPwd]       = useState("");
  const [phone, setPhone]                 = useState("");
  const [phoneHint, setPhoneHint] = useState("");

  function changePhone(input: HTMLInputElement) {
    const raw = input.value;
    const next = formatPhone(raw);
    if (next === null) {
      input.value = phone;
      setPhoneHint("Введите номер телефона. Для международного номера начните с +.");
      return;
    }
    const offset = input.selectionStart ?? raw.length;
    const remaining = raw.slice(offset).replace(/\D/g, "").length;
    input.value = next;
    let pos = next.length;
    for (let n = remaining; n && pos; ) {
      if (/\d/.test(next[--pos])) n--;
    }
    input.setSelectionRange(pos, pos);
    setPhone(next);
    setPhoneHint("");
  }

  const [companyName, setCompanyName]     = useState("");
  const [inn, setInn]                     = useState("");
  const [contactName, setContactName]     = useState("");
  const [notes, setNotes]                 = useState("");

  // Shared region IDs for both customer and expert
  const [regionIds, setRegionIds]         = useState<string[]>([]);

  // All directions — needed for cert → direction fallback lookup
  const [allDirections, setAllDirections] = useState<Array<{ id: string; name: string }>>([]);

  // Expert certificates
  const [certNumbers, setCertNumbers]       = useState<string[]>([""]);
  const [certResults, setCertResults]       = useState<(CertResult | null)[]>([null]);
  const [certVerifying, setCertVerifying]   = useState<boolean[]>([false]);
  // Resolved direction names shown on success screen
  const [registeredDirNames, setRegisteredDirNames] = useState<string[]>([]);
  const [certWarnings, setCertWarnings]             = useState<string[]>([]);

  // DEV: show verification token on success screen for manual testing
  const [verificationToken, setVerificationToken] = useState<string | null>(null);

  const [reviewRequired,setReviewRequired]=useState(false);
  const [verifiedCount,setVerifiedCount]=useState(0);

  useEffect(() => {
    fetch("/api/palata/expertise-directions")
      .then(r => r.json())
      .then(({ rows }) => setAllDirections((rows ?? []) as Array<{ id: string; name: string }>))
      .catch(() => {});
  }, []);

  // Consent checkboxes
  const [consentPersonal, setConsentPersonal]   = useState(false);
  const [consentMarketing, setConsentMarketing] = useState(false);
  const [consentRules, setConsentRules]         = useState(false);
  const [openDoc, setOpenDoc]                   = useState<"personal" | "rules" | "privacy" | "marketing" | null>(null);

  const [tripReady, setTripReady]         = useState(false);
  const [palataOk, setPalataOk]           = useState(false);
  const [palataNum, setPalataNum]         = useState("");
  const [centrsudOk, setCentrsudOk]       = useState(false);
  const [centrsudNum, setCentrsudNum]     = useState("");
  const [bio, setBio]                     = useState("");

  function addCert() {
    setCertNumbers(p => [...p, ""]);
    setCertResults(p => [...p, null]);
    setCertVerifying(p => [...p, false]);
  }
  function removeCert(idx: number) {
    setCertNumbers(p => p.filter((_, i) => i !== idx));
    setCertResults(p => p.filter((_, i) => i !== idx));
    setCertVerifying(p => p.filter((_, i) => i !== idx));
  }
  function updateCert(idx: number, val: string) {
    setCertNumbers(p => p.map((v, i) => i === idx ? val : v));
    setCertResults(p => p.map((v, i) => i === idx ? null : v));
  }
  async function verifyCert(idx: number) {
    const raw = certNumbers[idx];
    if (!raw.trim()) return;
    setCertVerifying(p => p.map((v, i) => i === idx ? true : v));
    const result = await verifyCertificate(raw, allDirections, fullName);
    setCertResults(p => p.map((v, i) => i === idx ? result : v));
    setCertVerifying(p => p.map((v, i) => i === idx ? false : v));
  }

  function chooseRole(r: Role) {
    navigate("/register?role="+r,{replace:true});
    setError(null);
    setRole(r);
    setRegionIds([]);
    setStep("form");
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    // ── Client-side validation ─────────────────────────────────────────────
    const tel = (e.currentTarget as HTMLFormElement).elements.namedItem("phone") as HTMLInputElement;
    const digits = phone.replace(/\D/g, "");
    if (tel.value !== phone || !/^\d{10,15}$/.test(digits) || (phone.startsWith("+7") && digits.length !== 11)) {
      tel.value = phone;
      setPhoneHint("Проверьте номер телефона с кодом города или страны.");
      tel.focus();
      return;
    }
    if (role==="expert" && centrsudOk && !centrsudNum.trim()) {setError("Укажите номер в реестре СРО «ЦСЭ».");return;}
    if (!fullName.trim()) { setError("Введите ФИО"); return; }
    if (password.length < 8) { setError("Пароль должен быть не менее 8 символов"); return; }
    if (password !== confirmPwd) { setError("Пароли не совпадают"); return; }
    if (role === "expert" && regionIds.length === 0) {
      setError("Укажите хотя бы один регион работы.");
      return;
    }

    setLoading(true);

    let accountCreated = false;
    try {
    // ── Email duplicate check in Palata DB (PostgreSQL) ────────────────────
    {
      const checkRes = await fetch("/api/palata/customer-register/check-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase() }),
      });
      const checkBody = await checkRes.json().catch(() => null);
      if (checkBody?.error === "EMAIL_ALREADY_EXISTS") {
        setError("Пользователь с данной почтой уже зарегистрирован. Войдите в систему.");
        setLoading(false);
        return;
      }
    }

    // ── Pre-verify certs for expert ────────────────────────────────────────
    let preVerified: (CertResult | null)[] = [...certResults];
    let verifiedCerts: CertResult[]        = [];
    let newCertWarnings: string[]          = [];

    if (role==="expert" && import.meta.env.VITE_PSE_LIVE==="1") {
      const submitted=palataOk ? [...new Set(certNumbers.map(n=>n.trim()).filter(Boolean))] : [];
      const response=await fetch("/api/palata/enroll",{
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({email:email.trim(),password,full_name:fullName.trim(),phone:phone.trim(),
          consent_personal_data:consentPersonal,consent_platform_rules:consentRules,consent_marketing:consentMarketing,
          certs:submitted,regions:regionIds,trip:tripReady,sro:centrsudOk?centrsudNum.trim():null})
      });
      const result=await response.json();
      setLoading(false);
      if (!response.ok||!result.success) {
        setError(result.message||"Не удалось завершить регистрацию. Проверьте почту.");
        return;
      }
      setRegisteredDirNames([]);
      setCertWarnings(result.unmapped ? ["Не все направления удалось определить. Уточните их в Палате. Сертификаты сохранены."] : !result.review && (result.unmatched ?? (result.verifiedCount && result.verifiedCount < submitted.length)) ? ["Проверьте номер и ФИО в сертификате. Если они указаны верно, обратитесь в Палату."] : []);
      setVerifiedCount(result.verifiedCount ?? 0);
      setReviewRequired(result.review===true);
      setStep("success");
      return;
    }
    if(role==="expert"){
      for(const [i,n] of certNumbers.entries()) if(n.trim()) preVerified[i]=await verifyCertificate(n,allDirections,fullName);
      setCertResults(preVerified);
      verifiedCerts=preVerified.filter((r): r is CertResult=>r?.status==="verified");
      if(!palataOk || !verifiedCerts.length){setError("Проверьте ФИО и номер сертификата.");setLoading(false);return;}
    }
    // ── Register via auth-service ──────────────────────────────────────────
    const registerResult = await authRegister({
      email:                  email.trim(),
      password,
      full_name:              fullName.trim(),
      phone:                  phone.trim() || null,
      consent_personal_data:  consentPersonal,
      consent_platform_rules: consentRules,
      consent_marketing:      consentMarketing,
    });

    if (!registerResult.success) {
      const msg = registerResult.message.toLowerCase();
      if (
        msg.includes("already") || msg.includes("exists") || msg.includes("registered") ||
        msg === "ошибка регистрации"
      ) {
        setError("Пользователь с данной почтой уже зарегистрирован. Войдите в систему или используйте другой email.");
      } else if (msg.includes("rate limit") || msg.includes("too many")) {
        setError("Слишком много попыток. Подождите немного и попробуйте снова.");
      } else if (msg.includes("invalid email") || msg.includes("email")) {
        setError("Введите корректный email-адрес.");
      } else if (msg.includes("password")) {
        setError("Пароль не соответствует требованиям. Используйте не менее 8 символов.");
      } else {
        setError("Не удалось создать аккаунт. Попробуйте ещё раз.");
      }
      setLoading(false);
      return;
    }

    const userId = registerResult.user_id;
    accountCreated = true;

    // ── Write palata_users row (PostgreSQL) ────────────────────────────────
    {
      const createUserRes = await fetch("/api/palata/customer-register/create-user", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id:        userId,
          role,
          full_name: fullName.trim(),
          email:     email.trim().toLowerCase(),
          phone:     phone.trim() || null,
          is_active: true,
        }),
      });
      const createUserBody = await createUserRes.json().catch(() => null);
      if (!createUserRes.ok || !createUserBody?.success) {
        console.error("[register] palata_users insert:", createUserBody?.message ?? createUserRes.status);
        setError("Не удалось сохранить данные пользователя. Попробуйте ещё раз.");
        setLoading(false);
        return;
      }
    }

    // ── Write profile tables ───────────────────────────────────────────────
    if (role === "customer") {
      const upsertProfileRes = await fetch("/api/palata/customer-register/upsert-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_id:      userId,
          company_name: companyName.trim() || null,
          inn:          inn.trim() || null,
          contact_name: contactName.trim() || null,
          notes:        notes.trim() || null,
          region_id:    regionIds[0] ?? null,
        }),
      });
      const upsertProfileBody = await upsertProfileRes.json().catch(() => null);
      if (!upsertProfileRes.ok || !upsertProfileBody?.success) {
        console.error("[register] palata_customer_profiles upsert:", upsertProfileBody?.message ?? upsertProfileRes.status);
      }

    } else {
      // expert_profiles
      const epRes = await fetch("/api/palata/expert-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_id:                          userId,
          bio:                              bio.trim() || null,
          business_trip_ready:              tripReady,
          accepts_requests:                 true,
          palata_registry_verified:         palataOk,
          palata_registry_number:           palataOk ? palataNum.trim() || null : null,
          centrsudexpert_verified:          import.meta.env.VITE_PALATA_PILOT === "1" ? false : centrsudOk,
          centrsudexpert_registry_number:   centrsudOk ? centrsudNum.trim() || null : null,
        }),
      });
      const epBody = await epRes.json().catch(() => null);
      if (!epRes.ok || !epBody?.success) {
        console.error("[EXPERT-REGISTER] profile save failed", { step: "expert_profiles", error: epBody?.error ?? epBody?.message ?? epRes.status });
        setError("Не удалось сохранить профиль эксперта. Аккаунт создан — попробуйте войти и заполнить профиль через личный кабинет.");
        setLoading(false);
        return;
      }
      console.log("[EXPERT-REGISTER] profile saved", { userId });

      const unsaved: string[] = [];
      // directions → PostgreSQL via no-auth registration endpoint
      const dirIds   = mergeDirectionIds(verifiedCerts);
      const dirNames = dirIds.map(id => allDirections.find(d => d.id === id)?.name ?? id);
      setRegisteredDirNames(dirNames);
      setCertWarnings(newCertWarnings);

      {
        const dirRes = await fetch("/api/palata/expert-register/save-directions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: userId, direction_ids: dirIds }),
        });
        const dirBody = await dirRes.json().catch(() => null);
        if (!dirRes.ok || !dirBody?.success) { unsaved.push("направления экспертизы"); console.error("[EXPERT-REGISTER] directions save failed", { step: "save-directions", count: dirIds.length, error: dirBody?.error ?? dirRes.status }); }
        else console.log("[EXPERT-REGISTER] directions saved", { userId, count: dirIds.length });
      }

      // certificates → PostgreSQL via no-auth registration endpoint
      {
        const certsPayload = verifiedCerts.map(r => ({
          certificate_number: r.number,
          status:             "verified",
          cert_valid_to:      r.validTo ?? null,
          cert_expert_name:   r.expertName ?? null,
          cert_direction_ids: r.directionIds,
        }));
        const certRes = await fetch("/api/palata/expert-register/save-certificates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: userId, certs: certsPayload }),
        });
        const certBody = await certRes.json().catch(() => null);
        if (!certRes.ok || !certBody?.success) { unsaved.push("сертификаты"); console.error("[EXPERT-REGISTER] certificates save failed", { step: "save-certificates", count: certsPayload.length, error: certBody?.error ?? certRes.status }); }
        else console.log("[EXPERT-REGISTER] certificates saved", { userId, count: certsPayload.length });
      }

      // regions → PostgreSQL via no-auth registration endpoint
      {
        const regRes = await fetch("/api/palata/expert-register/save-regions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: userId, region_ids: regionIds }),
        });
        const regBody = await regRes.json().catch(() => null);
        if (!regRes.ok || !regBody?.success) { unsaved.push("регионы работы"); console.error("[EXPERT-REGISTER] regions save failed", { step: "save-regions", count: regionIds.length, error: regBody?.error ?? regRes.status }); }
        else console.log("[EXPERT-REGISTER] regions saved", { userId, count: regionIds.length });
      }

      if (unsaved.length) {
        setError("Аккаунт создан, но не удалось сохранить следующие сведения — " + unsaved.join(", ") + ". Подтвердите почту и обратитесь в ПСЭ. Повторно регистрироваться не нужно.");
        setLoading(false);
        return;
      }
      if (import.meta.env.VITE_PALATA_PILOT !== "1") runAllPendingMatching().catch(() => {});
    }

    // ── Show success screen ────────────────────────────────────────────────
    if (IS_DEV) {
      setVerificationToken(registerResult.verification_token ?? null);
    }
    if(role==="customer")await rememberRequest(email);
    setStep("success");
    } catch {
      setLoading(false);
      setError(accountCreated
        ? "Аккаунт создан. Соединение прервалось при сохранении анкеты. Подтвердите почту и проверьте профиль после входа."
        : "Не удалось получить ответ сервера. Проверьте почту перед повторной регистрацией.");
    }
    setLoading(false);
  }

  // ── Success screen ─────────────────────────────────────────────────────────
  if (step === "success") {
    return (
      <div className="min-h-[calc(100vh-72px)] bg-[#F4F4F4] flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-md space-y-4">
          <div className="bg-white rounded-2xl border border-[#D0D0D0] p-8 text-center shadow-sm">
            <div className="w-14 h-14 rounded-2xl bg-emerald-50 flex items-center justify-center mx-auto mb-5">
              <Check className="w-7 h-7 text-emerald-500" />
            </div>
            <h2 className="text-xl font-bold text-[#111111] mb-2">Спасибо за регистрацию</h2>
            <p className="text-sm text-[#666666] leading-relaxed mb-2">
              На почту{" "}
              <span className="font-semibold text-[#111111]">{email}</span>{" "}
              отправлено письмо для подтверждения регистрации.
            </p>
            <p className="text-sm text-[#666666] leading-relaxed mb-6">
              Откройте письмо «Подтверждение регистрации» и нажмите «Подтвердить email».
            </p>
            <p className="mb-6 rounded-xl bg-blue-50 p-4 text-left text-sm leading-relaxed text-[#163457] break-words">
              <strong>Письма нет во входящих?</strong> Проверьте «Спам» и «Промоакции» или найдите письмо по адресу info@platformaekspertov.ru. Если вы нашли его в спаме, нажмите «Не спам» и откройте письмо во входящих. Повторно регистрироваться не нужно.
            </p>
            <RegistrationHelp email={email}/>
            <p className="text-sm mb-4">Ошиблись в адресе? Для исправления напишите в Палату на <a className="underline" href="mailto:info@platformaekspertov.ru">info@platformaekspertov.ru</a>. Не создавайте второй аккаунт.</p>
            <Link href="/login">
              <button className="w-full btn-primary">Перейти на страницу входа</button>
            </Link>
          </div>

          {/* DEV ONLY: verification token for manual testing without SMTP */}
          {IS_DEV && verificationToken && (
            <div className="bg-yellow-50 border border-yellow-300 rounded-2xl p-4 space-y-2">
              <p className="text-[10px] font-bold uppercase tracking-widest text-yellow-700">
                DEV — Подтверждение email (без SMTP)
              </p>
              <p className="text-xs text-yellow-800 leading-relaxed">
                Перейдите по ссылке ниже, чтобы подтвердить email вручную:
              </p>
              <a
                href={`/auth/callback?token=${verificationToken}`}
                className="block text-xs font-mono text-yellow-900 underline break-all"
              >
                /auth/callback?token={verificationToken}
              </a>
            </div>
          )}

          {role === "expert" && (
            <>
              {/* Warnings for invalid certs */}
              {certWarnings.map((msg, i) => (
                <div key={i} className="bg-amber-50 border border-amber-200 rounded-2xl p-4">
                  <p className="text-sm text-amber-800 leading-relaxed">{msg}</p>
                </div>
              ))}

              {/* Found directions */}
              <div className="bg-white rounded-2xl border border-[#D0D0D0] p-6 shadow-sm">
                <p className="text-[10px] font-bold uppercase tracking-widest text-[#666666] mb-3">
                  Направления экспертизы
                </p>
                {registeredDirNames.length > 0 ? (
                  <ul className="space-y-2">
                    {registeredDirNames.map(name => (
                      <li key={name} className="flex items-center gap-2 text-sm text-[#111111]">
                        <Check className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                        {name}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-slate-400">
                    {reviewRequired ? "Регистрация принята. Подтвердите почту и заполните анкету. Сертификат требует проверки Палатой." : verifiedCount ? "Добавлено сертификатов из реестра Палаты — "+verifiedCount+". Посмотреть их можно в личном кабинете." : "Регистрация принята. Подтвердите почту и заполните анкету. Чтобы получать заказы, обратитесь в Палату судебных экспертов для подтверждения сертификата."}
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // ── Role selection screen ──────────────────────────────────────────────────
  if (step === "role") {
    return (
      <div className="min-h-[calc(100vh-72px)] bg-[#F4F4F4] flex items-center justify-center px-4 py-12">
        <div className="pse-roles w-full max-w-lg">
          <div className="text-center mb-8">
            <p className="text-[10px] font-bold uppercase tracking-widest text-[#666666] mb-3">Регистрация</p>
            <h1 className="text-2xl font-bold text-[#111111] mb-2">Выберите роль</h1>
            <p className="text-sm text-[#666666]">Как вы планируете пользоваться площадкой?</p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
            <button
              onClick={() => chooseRole("customer")}
              className="bg-white rounded-2xl border border-[#D0D0D0] p-6 hover:border-[#D0D0D0] hover:shadow-md transition-all text-left group"
            >
              <div className="w-10 h-10 rounded-xl bg-[#F4F4F4] border border-[#D0D0D0] flex items-center justify-center mb-4">
                <Building2 className="w-5 h-5 text-[#002B5C]" />
              </div>
              <p className="text-sm font-bold text-[#111111] mb-1 group-hover:text-[#002B5C] transition-colors">Заказчик</p>
              <p className="text-xs text-[#666666] leading-relaxed">
                Хочу заказать экспертизу или рецензию на заключение и выбрать исполнителя
              </p>
            </button>

            <button
              onClick={() => chooseRole("expert")}
              className="bg-white rounded-2xl border border-[#D0D0D0] p-6 hover:border-[#D0D0D0] hover:shadow-md transition-all text-left group"
            >
              <div className="w-10 h-10 rounded-xl bg-[#F4F4F4] border border-[#D0D0D0] flex items-center justify-center mb-4">
                <GraduationCap className="w-5 h-5 text-[#002B5C]" />
              </div>
              <p className="text-sm font-bold text-[#111111] mb-1 group-hover:text-[#002B5C] transition-colors">Эксперт</p>
              <p className="text-xs text-[#666666] leading-relaxed">
                Хочу получать и передавать заказы, находить коллег для совместной работы
              </p>
            </button>
          </div>

          <p className="text-center text-xs text-[#666666]">
            Уже есть аккаунт?{" "}
            <Link href="/login" className="text-[#002B5C] font-semibold hover:underline">Войти</Link>
          </p>
        </div>
      </div>
    );
  }

  // ── Registration form ──────────────────────────────────────────────────────
  return (
    <div className="min-h-[calc(100vh-72px)] bg-[#F4F4F4] px-4 py-10">
      <div className="pse-registration">
        <aside>
          <button type="button" className="pse-back" onClick={() => {navigate("/register",{replace:true});setStep("role");}}><ChevronLeft size={16}/> Выбрать другую роль</button>
          <h1>Регистрация <span>{role === "customer" ? "заказчика" : "эксперта"}</span></h1>
          <p>{role === "customer" ? "Создайте аккаунт, чтобы разместить заявку и обсудить условия с экспертами." : "Зарегистрироваться и заполнить анкету можно без сертификата. Для получения заказов потребуется его подтверждение."}</p>
          <ol>
            <li><i className="pse-icon ico-doc"/>Создайте аккаунт</li>
            <li><i className="pse-icon ico-send"/>Подтвердите почту</li>
            <li><i className="pse-icon ico-case"/>{role==="expert" ? "Заполните анкету эксперта" : "Опишите задачу"}</li>
          </ol>
        </aside>
        <form onSubmit={handleSubmit} className="space-y-4">

          <div className="bg-white rounded-2xl border border-[#D0D0D0] p-5">
            <p className="text-[10px] font-bold uppercase tracking-widest text-[#666666] mb-4">Данные аккаунта</p>
            <div className="space-y-3">
              <div>
                <Label required>ФИО</Label>
                <input type="text" name="full_name" autoComplete="name" value={fullName} onChange={e => {setFullName(e.target.value);setCertResults(p=>p.map(()=>null));}}
                  required placeholder="Иванов Иван Иванович" className={inputClass()} />
                {role === "expert" && (
                  <p className="text-xs text-slate-400 mt-1">
                    Укажите все части ФИО полностью, как в сертификате. Порядок слов не важен.
                  </p>
                )}
              </div>
              <div>
                <Label required>Электронная почта</Label>
                <input type="email" name="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)}
                  required placeholder="example@domain.ru" className={inputClass()} />
              </div>
              <div>
                <Label required>Телефон</Label>
                <input type="tel" name="phone" aria-label="Телефон" required autoComplete="tel" inputMode="tel"
                  aria-describedby={phoneHint ? "phone-hint" : undefined}
                  value={phone} onChange={e => changePhone(e.currentTarget)}
                  onBlur={e => { if (e.currentTarget.value !== phone) changePhone(e.currentTarget); }}
                  placeholder="+7 (999) 000-00-00" className={inputClass()} />
                {phoneHint && <p id="phone-hint" role="alert" className="text-xs text-red-700 mt-1">{phoneHint}</p>}
              </div>
              <div>
                <Label required>Пароль</Label>
                <div className="relative">
                  <input type={showPwd ? "text" : "password"} name="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)}
                    required minLength={8} placeholder="Не менее 8 символов" className={inputClass("pr-10")} />
                  <button type="button" onClick={() => setShowPwd(v => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                    {showPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
              <div>
                <Label required>Повторите пароль</Label>
                <input type={showPwd ? "text" : "password"} name="confirm_password" autoComplete="new-password" value={confirmPwd} onChange={e => setConfirmPwd(e.target.value)}
                  required placeholder="Повторите пароль" className={inputClass()} />
              </div>
            </div>
          </div>

          {role === "customer" && (
            <div className="bg-white rounded-2xl border border-[#D0D0D0] p-5">
              <p className="text-[10px] font-bold uppercase tracking-widest text-[#666666] mb-4">Данные организации</p>
              <div className="space-y-3">
                <div>
                  <Label>Компания / Организация</Label>
                  <input type="text" value={companyName} onChange={e => setCompanyName(e.target.value)}
                    placeholder='ООО «Ромашка»' className={inputClass()} />
                </div>
                <div>
                  <Label>ИНН</Label>
                  <input type="text" value={inn} onChange={e => setInn(e.target.value)}
                    placeholder="7700000000" className={inputClass("font-mono")} />
                </div>
                <div>
                  <Label>Контактное лицо</Label>
                  <input type="text" value={contactName} onChange={e => setContactName(e.target.value)}
                    placeholder="Иванов Иван Иванович" className={inputClass()} />
                </div>
                <div>
                  <Label>Регион</Label>
                  <RegionMultiSelect
                    selectedIds={regionIds}
                    onChange={setRegionIds}
                    max={1}
                    placeholder="Выберите регион присутствия…"
                  />
                </div>
                <div>
                  <Label>Примечания</Label>
                  <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={3}
                    placeholder="Дополнительная информация..." className={inputClass("resize-none")} />
                </div>
              </div>
            </div>
          )}

          {role === "expert" && (
            <>
              {/* Регионы работы */}
              <div className="bg-white rounded-2xl border border-[#D0D0D0] p-5">
                <p className="text-[10px] font-bold uppercase tracking-widest text-[#666666] mb-3">
                  Регионы работы <span className="text-red-500">*</span>
                </p>
                <RegionMultiSelect
                  selectedIds={regionIds}
                  onChange={setRegionIds}
                  placeholder="Выберите регионы работы…"
                />
                {regionIds.length === 0 && (
                  <p className="mt-1.5 text-xs text-slate-400">Укажите хотя бы один регион</p>
                )}
              </div>

              {/* Статус и реестры */}
              <div className="bg-white rounded-2xl border border-[#D0D0D0] p-5 space-y-4">
                <p className="text-[10px] font-bold uppercase tracking-widest text-[#666666]">Статус и реестры</p>

                <label className="flex items-start gap-3 cursor-pointer">
                  <input type="checkbox" checked={tripReady} onChange={e => setTripReady(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-[#002B5C]" />
                  <div>
                    <p className="text-sm font-medium text-slate-800">Готов к командировкам</p>
                    <p className="text-xs text-slate-400">Выезд в другой регион</p>
                  </div>
                </label>

                {/* ПСЭ: checkbox + сертификаты внутри */}
                <div className="space-y-3">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input type="checkbox" checked={palataOk} onChange={e => setPalataOk(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-[#002B5C]" />
                    <p className="text-sm font-medium text-slate-800">Указать сертификат Палаты судебных экспертов сейчас</p>
                  </label>
                  {palataOk ? (
                    <div className="ml-7">
                      <p className="text-xs text-slate-400 mb-3">
                        {import.meta.env.VITE_PSE_LIVE==="1" ? "Введите один номер, например 003231. Остальные действующие сертификаты найдём по вашему полному ФИО и добавим в кабинет, если данные совпадут." : "Введите цифры номера, например 003231."}
                      </p>
                      <CertificateInputList
                        numbers={certNumbers}
                        results={certResults}
                        verifying={certVerifying}
                        onChange={updateCert}
                        onVerify={verifyCert}
                        onAdd={import.meta.env.VITE_PSE_LIVE==="1" ? undefined : addCert}
                        onRemove={removeCert}
                      />
                      {certResults.some(x=>x && x.status!=="verified" && x.status!=="idle") &&
                        <button type="button" className="underline text-blue-800" onClick={()=>{setPalataOk(false);setCertNumbers([""]);setCertResults([null]);}}>Продолжить без номера</button>}
                    </div>
                  ) : (
                    <p className="ml-7 text-xs text-slate-400">
                      Можно продолжить без номера и подтвердить сертификат позже через Палату.
                    </p>
                  )}
                </div>

                {/* СРО ЦСЭ */}
                {import.meta.env.VITE_PALATA_PILOT === "1" && <p className="text-sm text-slate-600">Площадка работает в тестовом режиме.</p>}
                <div className="space-y-2">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input type="checkbox" checked={centrsudOk} onChange={e => setCentrsudOk(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-[#002B5C]" />
                    <p className="text-sm font-medium text-slate-800">Я участник СРО «ЦСЭ»</p>
                  </label>
                  {centrsudOk && (
                    <input type="text" required maxLength={80} value={centrsudNum} onChange={e => setCentrsudNum(e.target.value)}
                      placeholder="Номер в реестре СРО «ЦСЭ»" className={inputClass("font-mono ml-7")} />
                  )}
                </div>
              </div>

              {import.meta.env.VITE_PALATA_PILOT === "1" ? <p>После подтверждения почты заполните анкету эксперта, чтобы получать заказы и участвовать в жизни сообщества.</p> : (

              <div className="bg-white rounded-2xl border border-[#D0D0D0] p-5">
                <p className="text-[10px] font-bold uppercase tracking-widest text-[#666666] mb-3">Описание опыта</p>
                <textarea value={bio} onChange={e => setBio(e.target.value)} rows={4}
                  placeholder="Опишите ваш опыт, специализации, достижения..."
                  className={inputClass("resize-none")} />
              </div>
              )}
            </>
          )}

          {/* ── Consent checkboxes ──────────────────────────────────────── */}
          <div className="bg-white rounded-2xl border border-[#D0D0D0] p-5 space-y-4">
            <p className="text-[10px] font-bold uppercase tracking-widest text-[#666666]">Согласия</p>

            {/* 1. Personal data consent + privacy policy */}
            <label className="flex items-start gap-3 cursor-pointer group">
              <div className={`mt-0.5 w-4 h-4 flex-shrink-0 rounded border-2 flex items-center justify-center transition-colors ${consentPersonal ? "bg-[#002B5C] border-[#002B5C]" : "border-slate-300 group-hover:border-[#002B5C]"}`}>
                {consentPersonal && <Check className="w-2.5 h-2.5 text-white" strokeWidth={3} />}
                <input type="checkbox" className="sr-only" checked={consentPersonal} onChange={e => setConsentPersonal(e.target.checked)} />
              </div>
              <span className="text-sm text-slate-700 leading-snug">
                Я соглашаюсь{" "}
                <button
                  type="button"
                  onClick={() => setOpenDoc("personal")}
                  className="text-[#002B5C] underline underline-offset-2 hover:text-[#0F4C9A] inline"
                >
                  на обработку персональных данных
                </button>
                {" "}в соответствии с{" "}
                <button
                  type="button"
                  onClick={() => setOpenDoc("privacy")}
                  className="text-[#002B5C] underline underline-offset-2 hover:text-[#0F4C9A] inline"
                >
                  политикой конфиденциальности
                </button>
                <span className="text-red-500 ml-0.5">*</span>
              </span>
            </label>

            {/* 2. Platform rules */}
            <label className="flex items-start gap-3 cursor-pointer group">
              <div className={`mt-0.5 w-4 h-4 flex-shrink-0 rounded border-2 flex items-center justify-center transition-colors ${consentRules ? "bg-[#002B5C] border-[#002B5C]" : "border-slate-300 group-hover:border-[#002B5C]"}`}>
                {consentRules && <Check className="w-2.5 h-2.5 text-white" strokeWidth={3} />}
                <input type="checkbox" className="sr-only" checked={consentRules} onChange={e => setConsentRules(e.target.checked)} />
              </div>
              <span className="text-sm text-slate-700 leading-snug">
                Я ознакомлен и согласен с{" "}
                <button
                  type="button"
                  onClick={() => setOpenDoc("rules")}
                  className="text-[#002B5C] underline underline-offset-2 hover:text-[#0F4C9A] inline"
                >
                  правилами работы на Платформе
                </button>
                <span className="text-red-500 ml-0.5">*</span>
              </span>
            </label>

            {/* 3. Marketing — optional */}
            <label className="flex items-start gap-3 cursor-pointer group">
              <div className={`mt-0.5 w-4 h-4 flex-shrink-0 rounded border-2 flex items-center justify-center transition-colors ${consentMarketing ? "bg-[#002B5C] border-[#002B5C]" : "border-slate-300 group-hover:border-[#002B5C]"}`}>
                {consentMarketing && <Check className="w-2.5 h-2.5 text-white" strokeWidth={3} />}
                <input type="checkbox" className="sr-only" checked={consentMarketing} onChange={e => setConsentMarketing(e.target.checked)} />
              </div>
              <span className="text-sm text-slate-500 leading-snug">
                Я соглашаюсь{" "}
                <button
                  type="button"
                  onClick={() => setOpenDoc("marketing")}
                  className="text-[#002B5C] underline underline-offset-2 hover:text-[#0F4C9A] inline"
                >
                  на получение рекламных писем по электронной почте
                </button>
                {" "}(необязательно)
              </span>
            </label>
          </div>

          {error && (
            <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3">
              <p className="text-sm text-red-700">{error}</p>
              {/уже зарегистрирован/i.test(error) && <RegistrationHelp key={email} email={email}/>}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !consentPersonal || !consentRules}
            className="w-full btn-primary py-3 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? "Создание аккаунта…" : "Зарегистрироваться"}
          </button>

          <p className="text-center text-xs text-[#666666] pb-2">
            Уже есть аккаунт?{" "}
            <Link href="/login" className="text-[#002B5C] font-semibold hover:underline">Войти</Link>
          </p>

        </form>
      </div>

      {/* ── Document modal ──────────────────────────────────────────────── */}
      {openDoc && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
          onClick={() => setOpenDoc(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[80vh] flex flex-col"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-[#E0E0E0]">
              <h2 className="text-sm font-bold text-[#111111]">
                {openDoc === "personal" ? "Согласие на обработку персональных данных"
                  : openDoc === "privacy" ? "Политика конфиденциальности"
                  : openDoc === "marketing" ? "Согласие на получение рекламных сообщений"
                  : "Правила работы на Платформе"}
              </h2>
              <button
                type="button"
                onClick={() => setOpenDoc(null)}
                className="text-slate-400 hover:text-slate-600 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 min-h-0">
              <iframe
                src={
                  openDoc === "personal" ? "/documents/personal-data-consent.pdf"
                  : openDoc === "privacy" ? "/documents/privacy-policy.pdf"
                  : openDoc === "marketing" ? "/documents/marketing-consent.pdf"
                  : "/documents/platform-rules.pdf"
                }
                className="w-full h-full border-0"
                style={{ minHeight: "400px" }}
                title={
                  openDoc === "personal" ? "Согласие на обработку персональных данных"
                  : openDoc === "privacy" ? "Политика конфиденциальности"
                  : openDoc === "marketing" ? "Согласие на получение рекламных сообщений"
                  : "Правила работы на Платформе"
                }
              />
            </div>
            <div className="px-6 py-4 border-t border-[#E0E0E0] flex items-center gap-3">
              <a
                href={
                  openDoc === "personal" ? "/documents/personal-data-consent.pdf"
                  : openDoc === "privacy" ? "/documents/privacy-policy.pdf"
                  : openDoc === "marketing" ? "/documents/marketing-consent.pdf"
                  : "/documents/platform-rules.pdf"
                }
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 text-center text-sm text-[#002B5C] underline underline-offset-2 hover:text-[#0F4C9A]"
              >
                Открыть документ в новой вкладке
              </a>
              <button
                type="button"
                onClick={() => setOpenDoc(null)}
                className="btn-primary py-2.5 px-6"
              >
                Закрыть
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
