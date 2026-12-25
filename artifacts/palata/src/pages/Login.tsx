import {RegistrationHelp,takeRequest} from "./RegistrationHelp";
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Eye, EyeOff, ArrowRight, CheckCircle, XCircle } from "lucide-react";
import { useAuth } from "@/lib/useAuth";
import type { PalataRole } from "@/lib/authContext";

const ROLE_DESTINATIONS: Record<PalataRole, string> = {
  customer: "/customer",
  expert:   "/expert",
  admin:    "/admin",
};

type Banner =
  | { kind: "success"; message: string; sub?: string }
  | { kind: "warning"; message: string }
  | { kind: "error";   message: string };

function parseBanners(): { banner: Banner | null; prefillEmail: string } {
  const params = new URLSearchParams(window.location.search);

  const emailVerified = params.get("emailVerified");
  const passwordReset = params.get("passwordReset");
  const reason        = params.get("reason") ?? "";
  const prefillEmail  = params.get("email") ?? "";

  if (passwordReset === "1") {
    return {
      banner: { kind: "success", message: "Пароль успешно изменён. Войдите с новым паролем." },
      prefillEmail,
    };
  }

  if (emailVerified === "1") {
    return {
      banner: { kind: "success", message: "Email успешно подтверждён.", sub: "Теперь войдите в личный кабинет." },
      prefillEmail,
    };
  }

  if (emailVerified === "0") {
    const message =
      reason === "invalid_token" ? "Ссылка подтверждения недействительна." :
      reason === "expired_token" ? "Срок действия ссылки истёк." :
      reason === "used_token"    ? "Email уже подтверждён." :
                                   "Не удалось подтвердить email.";
    return { banner: { kind: "error", message }, prefillEmail };
  }

  // Session expired — written by handleExpiredSession() in authClient.ts
  try {
    const expiredMsg = sessionStorage.getItem("palata_session_expired");
    if (expiredMsg) {
      sessionStorage.removeItem("palata_session_expired");
      return { banner: { kind: "warning", message: expiredMsg }, prefillEmail };
    }
  } catch {
    // sessionStorage unavailable — ignore
  }

  return { banner: null, prefillEmail };
}

export default function Login() {
  const [email, setEmail]           = useState("");
  const [password, setPassword]     = useState("");
  const [showPassword, setShowPw]   = useState(false);
  const [error, setError]           = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner]         = useState<Banner | null>(null);

  const { state, signIn } = useAuth();
  const [, navigate] = useLocation();

  useEffect(() => {
    const { banner: parsed, prefillEmail } = parseBanners();
    if (prefillEmail) setEmail(prefillEmail);
    if (parsed)       setBanner(parsed);

    const params = new URLSearchParams(window.location.search);
    if (params.has("emailVerified") || params.has("email") || params.has("reason") || params.has("passwordReset")) {
      history.replaceState(null, "", window.location.pathname);
    }
  }, []);

  useEffect(() => {
    if (state.kind === "authenticated") {
      const alert = sessionStorage.getItem("pse-alert");
      sessionStorage.removeItem("pse-alert");
      if (import.meta.env.VITE_PALATA_PILOT === "1" && alert && /^[a-f0-9-]{36}$/i.test(alert)) {
        navigate("/pilot?tab=messages&alert=" + alert);
        return;
      }
      const original = sessionStorage.getItem("palata-pilot-intent");
      void (async()=>{
      const saved=state.user.role==="customer"?await takeRequest(state.user.email):null;
      const intent = saved || original;
      sessionStorage.removeItem("palata-pilot-intent");
      const url = import.meta.env.VITE_PALATA_PILOT === "1" && state.user.role === "customer" && intent && ["exam","review","corporate"].includes(intent)
        ? "/customer/new-request?kind=" + intent
        : import.meta.env.VITE_PALATA_PILOT === "1" && state.user.role === "expert"
          ? "/pilot"
          : ROLE_DESTINATIONS[state.user.role] ?? "/";
      navigate(url);
      })();
    }
  }, [state, navigate]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setError(null);
    setSubmitting(true);

    const authResult = await signIn(email.trim(), password);

    if (authResult.error) {
      setSubmitting(false);
      setError(translateError(authResult.error));
    }
  }

  const inputClass =
    "w-full px-3 py-2.5 rounded-xl border border-[#D0D0D0] bg-white text-sm text-[#111111] placeholder:text-[#D0D0D0] focus:outline-none focus:ring-2 focus:ring-[#0F4C9A]/30 focus:border-[#0F4C9A] transition-all";

  if (state.kind === "loading") {
    return (
      <div className="min-h-[calc(100vh-72px)] flex items-center justify-center bg-[#F4F4F4]">
        <div className="h-5 w-5 rounded-full border-2 border-[#D0D0D0] border-t-[#002B5C] animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-[calc(100vh-72px)] flex items-center justify-center px-4 sm:px-6 py-8 bg-[#F4F4F4]">
      <div className="pse-login w-full max-w-sm">

        {/* Brand mark */}
        <div className="flex flex-col items-center mb-8">
          <i className="pse-icon ico-case" aria-hidden="true" />
          <h1 className="text-xl font-bold text-[#111111]">Вход в личный кабинет</h1>
          <p className="text-sm text-[#666666] mt-1 text-center">Палата судебных экспертов</p>
        </div>

        {/* Verification / password-reset banner */}
        {banner?.kind === "success" && (
          <div className="mb-4 flex items-start gap-3 rounded-xl bg-green-50 border border-green-200 px-4 py-3">
            <CheckCircle className="w-4 h-4 text-green-600 mt-0.5 shrink-0" />
            <div>
              <p className="text-sm font-semibold text-green-800">{banner.message}</p>
              {"sub" in banner && banner.sub && (
                <p className="text-xs text-green-700 mt-0.5">{banner.sub}</p>
              )}
            </div>
          </div>
        )}
        {banner?.kind === "warning" && (
          <div className="mb-4 flex items-start gap-3 rounded-xl bg-amber-50 border border-amber-200 px-4 py-3">
            <XCircle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
            <p className="text-sm text-amber-800 font-medium">{banner.message}</p>
          </div>
        )}
        {banner?.kind === "error" && (
          <div className="mb-4 flex items-start gap-3 rounded-xl bg-red-50 border border-red-200 px-4 py-3">
            <XCircle className="w-4 h-4 text-red-500 mt-0.5 shrink-0" />
            <p className="text-sm text-red-700 font-medium">{banner.message}</p>
          </div>
        )}

        {/* Login form */}
        <div className="bg-white rounded-2xl border border-[#D0D0D0] shadow-sm p-6">
          <form onSubmit={handleSubmit} className="space-y-4">

            <div>
              <label className="block text-xs font-semibold text-[#666666] mb-1.5">Email</label>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="you@example.com"
                required
                autoComplete="email"
                className={inputClass}
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-semibold text-[#666666]">Пароль</label>
                <a
                  href="/forgot-password"
                  onClick={e => { e.preventDefault(); navigate("/forgot-password"); }}
                  className="text-[10px] text-[#0F4C9A] hover:underline"
                >
                  Забыли пароль?
                </a>
              </div>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder="••••••••"
                  required
                  autoComplete="current-password"
                  className={`${inputClass} pr-10`}
                />
                <button
                  type="button"
                  onClick={() => setShowPw(v => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-[#D0D0D0] hover:text-[#666666] transition-colors"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {error && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-3">
                <p className="text-xs text-red-700 font-medium">{error}</p>
                {email && <RegistrationHelp key={email} email={email}/>}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || !email || !password}
              className="w-full inline-flex items-center justify-center gap-2 bg-[#002B5C] hover:bg-[#003a7a] active:bg-[#001f45] disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm px-4 py-2.5 rounded-full transition-all shadow-sm"
            >
              {submitting ? (
                <span className="h-4 w-4 rounded-full border-2 border-white/30 border-t-white animate-spin" />
              ) : (
                <ArrowRight className="w-4 h-4" />
              )}
              {submitting ? "Вход…" : "Войти"}
            </button>
          </form>
        </div>

        {/* Role hint */}
        <div className="mt-4 bg-white rounded-xl border border-[#D0D0D0] px-4 py-3">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-[#666666] mb-2">
            После входа вы будете перенаправлены
          </p>
          <div className="space-y-1 text-xs text-[#666666]">
            <p><span className="text-[#002B5C] font-semibold">Заказчик</span> → Личный кабинет заказчика</p>
            <p><span className="text-[#0F4C9A] font-semibold">Эксперт</span> → Личный кабинет эксперта</p>
            <p><span className="text-[#1557A8] font-semibold">Администратор</span> → Панель управления</p>
          </div>
        </div>

      </div>
    </div>
  );
}

function translateError(msg: string): string {
  const m = msg.toLowerCase();
  if (m.includes("invalid") || m.includes("credentials") || m.includes("password") || m.includes("not found"))
    return "Неверный email или пароль";
  if (m.includes("not confirmed") || m.includes("email") && m.includes("verif"))
    return "Подтвердите почту по ссылке в письме «Подтверждение регистрации». Если письма нет во входящих, проверьте «Спам» и «Промоакции».";
  if (m.includes("too many") || m.includes("rate limit"))
    return "Слишком много попыток. Подождите немного и попробуйте снова.";
  if (m.includes("network") || m.includes("fetch"))
    return "Не удалось подключиться к серверу. Проверьте интернет-соединение.";
  return msg;
}
