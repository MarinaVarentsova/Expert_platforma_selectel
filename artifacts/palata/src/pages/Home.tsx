// ─── Data ───────────────────────────────────────────────────────────────────

const STATS = [
  { value: "150+",   label: "Экспертов" },
  { value: "74",     label: "Региона" },
  { value: "1 000+", label: "Дел закрыто" },
  { value: "100%",   label: "Сертифицированы" },
];

const CRITERIA = [
  "направление исследования и специализация;",
  "подтверждённая квалификация эксперта;",
  "наличие сертификатов Палаты судебных экспертов;",
  "подтверждённый статус участника СРО «ЦСЭ»;",
  "сведения и документы в профиле эксперта.",
];

const EXAMPLES = [
  "В новом доме, в который только что заселились, появилась трещина в стене от пола до потолка. Нужно понять причину и выбрать эксперта.",
  "После ДТП нужно оценить повреждения автомобиля и понять, какой эксперт подойдёт для расчёта ущерба и проверки документов.",
];

const SITUATIONS = [
  {
    num: "1",
    title: "ДТП, залив, ущерб имуществу",
    desc: "Оценка ущерба, причин повреждений, объёма восстановительных работ.",
  },
  {
    num: "2",
    title: "Спор в суде или до суда",
    desc: "Подбор эксперта под предмет спора, документы и поставленные вопросы.",
  },
  {
    num: "3",
    title: "Проверка экспертного заключения",
    desc: "Анализ методики, исходных данных, логики исследования и выводов.",
  },
  {
    num: "4",
    title: "Строительные дефекты и качество строительства",
    desc: "Проверка качества работ, дефектов, соответствия проекту и нормативам.",
  },
];

const WHY_PLATFORM = [
  {
    title: "Проверка документов",
    desc: "Перед размещением эксперты проходят проверку документов и квалификации.",
  },
  {
    title: "Сертификация",
    desc: "На платформе представлены эксперты, имеющие сертификаты Палаты судебных экспертов.",
  },
  {
    title: "СРО «ЦСЭ»",
    desc: "После проверки в профиле эксперта появится отметка «Участник СРО „ЦСЭ“».",
  },
  {
    title: "Прямой контакт",
    desc: import.meta.env.VITE_PALATA_PILOT === "1" ? "До подтверждения сотрудничества стороны общаются в чате без обмена контактами." : "После подбора заказчик взаимодействует с экспертом напрямую.",
  },
];

const EXPERT_STEPS = [
  {
    n: "1",
    text: "Оформите сертификат Палаты судебных экспертов по своему направлению.",
    link: { href: "https://палатаэкспертов.рф/", label: "палатаэкспертов.рф →" },
  },
  { n: "2", text: "Зарегистрируйтесь на платформе и заполните профиль эксперта." },
  { n: "3", text: import.meta.env.VITE_PALATA_PILOT === "1" ? "Откликайтесь на заказы, передавайте работу коллегам и приглашайте соисполнителей." : "Начните получать интересные заказы для реализации профессиональных навыков." },
];

const MATCHING_STEPS = [
  { n: "1", text: "Заказчик описывает ситуацию своими словами." },
  { n: "2", text: "Система определяет направление исследования и профиль эксперта." },
  { n: "3", text: "Заказчик изучает экспертов и данные в профиле." },
  { n: "4", text: import.meta.env.VITE_PALATA_PILOT === "1" ? "Стороны согласуют цену и срок. После взаимного подтверждения открываются контакты." : "Заказчик выбирает эксперта и связывается с ним напрямую." },
];

// ─── Shared primitives ───────────────────────────────────────────────────────

const W = "max-w-6xl mx-auto px-4 sm:px-6 lg:px-8";

/** Horizontal card grid that collapses to single-column on mobile */
function CardGrid({ cols = 4, children }: { cols?: 2 | 3 | 4; children: React.ReactNode }) {
  const colCls =
    cols === 2 ? "grid-cols-1 sm:grid-cols-2" :
    cols === 3 ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3" :
                 "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4";
  return (
    <div className={`grid ${colCls} divide-y sm:divide-y-0 sm:divide-x divide-[#D0D0D0] border border-[#D0D0D0]`}>
      {children}
    </div>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

import React from "react";

export default function Home() {
  return (
    <div className="min-h-screen bg-white font-sans">

      {/* ════════════════════════════════════════════════════
          PLATFORM — Hero + Stats
      ════════════════════════════════════════════════════ */}
      <section id="platform" className="scroll-mt-[72px]">

        {/* Hero */}
        <div className={`${W} pt-10 pb-10 sm:pt-14 sm:pb-14`}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-8 xl:gap-14 items-center">

            {/* Left text */}
            <div className="order-1">
              <div className="inline-flex items-center gap-2 border border-[#D0D0D0] text-[#666666] text-xs font-medium px-3 py-1.5 rounded-full mb-6">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Закрытая профессиональная платформа
              </div>

              <h1 className="text-4xl sm:text-4xl lg:text-5xl xl:text-5xl font-bold text-[#111111] leading-[1.08] tracking-tight mb-4">
                Платформа<br />
                <span className="text-[#0F4C9A]">профессиональных</span><br />
                экспертов
              </h1>

              <p className="text-base sm:text-lg text-[#666666] leading-relaxed max-w-md">
                Автоподбор экспертов по специализации, региону, рейтингу.
              </p>
              {import.meta.env.VITE_PALATA_PILOT === "1" && <div className="mt-5 flex gap-3 flex-wrap text-sm font-semibold">
                <a className="rounded-lg bg-[#0F4C9A] text-white px-4 py-3" href="/customer/new-request">Заказать экспертизу</a>
                <a className="rounded-lg border border-[#0F4C9A] text-[#0F4C9A] px-4 py-3" href="/customer/new-request?kind=review">Заказать рецензию</a>
                <a className="text-[#0F4C9A]" href="/customer/new-request?kind=corporate">Обсудить корпоративный проект →</a>
              </div>}
            </div>

            {/* Right — video */}
            <div className="order-2">
              <div className="rounded-2xl overflow-hidden shadow-xl border border-[#D0D0D0]" style={{ aspectRatio: "16/9" }}>
                <iframe
                  src="/palata-promo/"
                  className="w-full h-full block"
                  style={{ border: "none" }}
                  allow="autoplay; fullscreen"
                  allowFullScreen
                  title="Как работает платформа"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Stats bar */}
        <div className="border-t border-[#D0D0D0] bg-[#F4F4F4]">
          <div className={`${W} py-8 sm:py-10`}>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-6 sm:gap-8">
              {STATS.map(({ value, label }) => (
                <div key={label} className="text-center">
                  <p className="text-2xl sm:text-3xl font-bold text-[#002B5C] tabular-nums">{value}</p>
                  <p className="text-xs text-[#666666] mt-1 uppercase tracking-wide">{label}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

      </section>

      {/* ════════════════════════════════════════════════════
          CUSTOMERS — Нужен эксперт / Подбор / Ситуации / Почему
      ════════════════════════════════════════════════════ */}
      <section id="customers" className="scroll-mt-[72px]">

        {/* Баннер 1 — Нужен эксперт? */}
        <div className="bg-white border-t border-[#D0D0D0]">
          <div className={`${W} py-14 sm:py-20`}>
            <div className="flex items-center gap-3 mb-6">
              <div className="w-1 h-5 bg-[#C0392B] shrink-0" />
              <p className="text-xs font-semibold text-[#002B5C] uppercase tracking-widest">
                Профессиональная платформа подбора экспертов
              </p>
            </div>

            <h2 className="text-3xl sm:text-4xl lg:text-6xl font-black text-[#111111] leading-[1.05] tracking-tight mb-5">
              Нужен эксперт?
            </h2>

            <p className="text-lg sm:text-xl font-bold text-[#111111] mb-4 leading-snug max-w-2xl">
              Опишите ситуацию — система подберёт подходящего эксперта
            </p>

            <p className="text-sm sm:text-base text-[#555555] leading-relaxed max-w-2xl">
              Не важно, требуется ли независимое исследование, рецензия, заключение эксперта
              или судебная экспертиза. Система помогает определить подходящее направление и
              подобрать экспертов по профилю задачи.
            </p>
          </div>
        </div>

        {/* Баннер 2 — Описание задачи / Критерии */}
        <div className="border-t border-[#D0D0D0]">
          <div className={`${W}`}>
            <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#D0D0D0]">

              {/* Left — white */}
              <div className="py-10 sm:py-14 md:pr-8 lg:pr-10 xl:pr-16 bg-white">
                <p className="text-[10px] font-bold uppercase tracking-widest text-[#002B5C] mb-1">
                  ОПИСАНИЕ ЗАДАЧИ
                </p>
                <p className="text-base font-bold text-[#111111] mb-6">
                  Подбор по содержанию обращения
                </p>

                <div className="border border-[#C0C0C0] rounded-lg p-4 mb-2 bg-white min-h-[100px]">
                  <p className="text-sm text-[#888888] leading-relaxed">
                    Опишите обстоятельства, документы, объект исследования и цель обращения.
                    Юридическую квалификацию запроса можно не указывать.
                  </p>
                </div>
                <div className="h-0.5 bg-[#C0392B] mb-8" />

                <p className="text-[10px] font-bold uppercase tracking-widest text-[#002B5C] mb-4">
                  ПРИМЕРЫ ОПИСАНИЯ
                </p>
                <ol className="space-y-3">
                  {EXAMPLES.map((ex, i) => (
                    <li key={i} className="flex gap-3">
                      <span className="text-sm font-bold text-[#111111] shrink-0">{i + 1}.</span>
                      <p className="text-sm text-[#444444] leading-relaxed">{ex}</p>
                    </li>
                  ))}
                </ol>
              </div>

              {/* Right — dark navy */}
              <div className="py-10 sm:py-14 md:pl-8 lg:pl-10 xl:pl-16 bg-[#002B5C]">
                <p className="text-[10px] font-bold uppercase tracking-widest text-white/60 mb-6">
                  ЧТО УЧИТЫВАЕТСЯ ПРИ ПОДБОРЕ
                </p>
                <ul className="space-y-4">
                  {CRITERIA.map((item, i) => (
                    <li key={i} className="flex gap-3 items-start">
                      <span className="mt-1.5 shrink-0 w-2 h-2 bg-[#C0392B] rounded-sm" />
                      <p className="text-sm text-white/90 leading-relaxed">{item}</p>
                    </li>
                  ))}
                </ul>
              </div>

            </div>
          </div>
        </div>

        {/* Баннер 3 — Не знаете какая экспертиза? */}
        <div className="bg-white border-t border-[#D0D0D0]">
          <div className={`${W} py-14 sm:py-20`}>
            <h2 className="text-3xl sm:text-4xl lg:text-5xl font-black text-[#111111] leading-[1.1] tracking-tight mb-4">
              Не знаете какая экспертиза нужна?<br />
              Это нормально.
            </h2>
            <p className="text-sm sm:text-base text-[#666666] mb-10">
              Выберите ситуацию. Система поможет подобрать эксперта нужного профиля.
            </p>

            <CardGrid cols={4}>
              {SITUATIONS.map((s) => (
                <div key={s.num} className="p-6 bg-white border-t-2 border-t-[#CC2222]">
                  <div className="w-6 h-[2px] bg-[#CC2222] mb-4" />
                  <p className="text-sm font-bold text-[#111111] leading-snug mb-2">{s.title}</p>
                  <p className="text-xs text-[#666666] leading-relaxed">{s.desc}</p>
                </div>
              ))}
            </CardGrid>
          </div>
        </div>

        {/* Почему заказчики выбирают платформу? */}
        <div className="bg-[#F4F4F4] border-t border-[#D0D0D0]">
          <div className={`${W} py-14 sm:py-20`}>
            <h2 className="text-3xl sm:text-4xl lg:text-5xl font-black text-[#111111] leading-[1.1] tracking-tight mb-10">
              Почему заказчики выбирают платформу?
            </h2>

            <CardGrid cols={4}>
              {WHY_PLATFORM.map(({ title, desc }) => (
                <div key={title} className="p-6 bg-white">
                  <div className="w-6 h-0.5 bg-[#C0392B] mb-5" />
                  <p className="text-sm font-bold text-[#111111] leading-snug mb-3">{title}</p>
                  <p className="text-xs text-[#666666] leading-relaxed">{desc}</p>
                </div>
              ))}
            </CardGrid>
          </div>
        </div>

      </section>

      {/* ════════════════════════════════════════════════════
          EXPERTS — Как начать / Как устроен подбор
      ════════════════════════════════════════════════════ */}
      <section id="experts" className="scroll-mt-[72px] bg-[#F4F4F4] border-t border-[#D0D0D0]">
        <div className={`${W} py-14 sm:py-20`}>

          {/* Overline */}
          <div className="flex items-center gap-3 mb-6">
            <div className="w-1 h-5 bg-[#C0392B] shrink-0" />
            <p className="text-xs font-semibold text-[#002B5C] uppercase tracking-widest">
              Для экспертов
            </p>
          </div>

          <h2 className="text-4xl sm:text-5xl font-black text-[#111111] leading-[1.05] tracking-tight mb-10">
            Как начать работу на платформе?
          </h2>

          {import.meta.env.VITE_PALATA_PILOT === "1" && <div className="bg-blue-50 rounded-xl p-5 mb-6 text-[#113e77]">
            <p className="mb-3">Площадка работает в тестовом режиме.</p>
            <a className="font-semibold underline" href="/pilot">Заказы и коллеги →</a>
          </div>}
          <CardGrid cols={3}>
            {EXPERT_STEPS.map(({ n, text, link }) => (
              <div key={n} className="p-6 bg-white">
                <div className="w-6 h-[3px] bg-[#C0392B] mb-4 rounded-sm" />
                <p className="text-sm font-bold text-[#111111] leading-snug">{text}</p>
                {link && (
                  <a
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-block mt-3 text-xs font-semibold text-[#0F4C9A] hover:text-[#002B5C] underline underline-offset-2 transition-colors"
                  >
                    {link.label}
                  </a>
                )}
              </div>
            ))}
          </CardGrid>

          <h2 className="text-3xl sm:text-4xl font-black text-[#111111] leading-[1.1] tracking-tight mt-14 mb-8">
            Как устроен подбор?
          </h2>

          <CardGrid cols={4}>
            {MATCHING_STEPS.map(({ n, text }) => (
              <div key={n} className="p-6 bg-white">
                <div className="w-6 h-[3px] bg-[#C0392B] mb-4 rounded-sm" />
                <p className="text-sm font-bold text-[#111111] leading-snug">{text}</p>
              </div>
            ))}
          </CardGrid>

        </div>
      </section>

      {/* ════════════════════════════════════════════════════
          PALATA-ORG
      ════════════════════════════════════════════════════ */}
      <section id="palata-org" className="scroll-mt-[72px] bg-[#002B5C]">
        <div className={`${W} py-14 sm:py-20`}>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-10 xl:gap-16 items-start">

            <div>
              <a
                href="https://палатаэкспертов.рф/"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 mb-6 cursor-pointer group"
              >
                <div className="w-1 h-5 bg-[#C0392B]" />
                <span className="text-xs font-semibold text-white/70 uppercase tracking-widest group-hover:text-white transition-colors">
                  Профессиональное сообщество
                </span>
              </a>
              <h2 className="text-4xl sm:text-5xl font-black text-white leading-[1.05] tracking-tight">
                Палата<br />судебных<br />экспертов<br />с 2014 года
              </h2>
            </div>

            <div className="space-y-5 lg:pt-14">
              <p className="text-sm sm:text-base text-white/80 leading-relaxed">
                Палата судебных экспертов занимается сертификацией экспертов и развитием профессионального сообщества экспертов.
              </p>
              <p className="text-sm sm:text-base text-white/80 leading-relaxed">
                Платформа позволяет заказчикам находить экспертов с подтверждённой квалификацией и актуальными документами.
              </p>
              <p className="text-sm sm:text-base text-white/80 leading-relaxed">
                Акцент сделан на прозрачности информации об экспертах: документы, квалификация, сертификаты и профессиональные статусы отображаются в профиле.
              </p>
            </div>

          </div>
        </div>
      </section>

      {/* ════════════════════════════════════════════════════
          FOOTER
      ════════════════════════════════════════════════════ */}
      <footer className="bg-[#001F45] border-t border-white/10">
        <div className={`${W} py-4 flex flex-col sm:flex-row items-center justify-between gap-3`}>
          <p className="text-xs text-white/50">
            © 2026 ООО «Палата судебных экспертов»
          </p>
          <a
            href="/documents/privacy-policy.pdf"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-white/50 hover:text-white/80 underline underline-offset-2 transition-colors"
          >
            Политика обработки персональных данных
          </a>
        </div>
      </footer>

    </div>
  );
}
