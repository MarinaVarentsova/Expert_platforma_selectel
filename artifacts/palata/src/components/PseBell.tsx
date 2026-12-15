import { useState, useEffect, useRef } from "react";
import { Bell } from "lucide-react";
import { getToken, palataFetch } from "@/lib/authClient";
import { device, unlink } from "@/lib/pilotDevice";
import "./PseBell.css";
export type Notice = {
  id: string;
  title: string;
  created: string;
  opened?: string;
  job?: string;
  thread?: string;
  post?: string;
  peer?: string;
  topic: string;
  response?: boolean;
};
export type Feed = { alerts: Notice[]; unread: number };
export const noticeUrl = (id: string) =>
  "/pilot?tab=messages&alert=" + encodeURIComponent(id);
export const notify = () => window.dispatchEvent(new Event("pse-update"));
export async function call<T = unknown>(
  data?: Record<string, unknown>,
  path = "",
): Promise<T> {
  const token = getToken();
  const r = await palataFetch("/api/palata/pilot/comms" + path, {
    method: data ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  const json = await r.json().catch(() => null);
  if (!r.ok || !json || token !== getToken())
    throw new Error(
      json?.error || "Не удалось загрузить сообщения. Обновите страницу.",
    );
  return json;
}
export function PseBell({ owner }: { owner: string }) {
  const [open, set] = useState(false),
    [data, feed] = useState<Feed>(),
    ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    if (!document.querySelector('link[rel="manifest"]')) {
      const manifest = document.createElement("link");
      manifest.rel = "manifest";
      manifest.href = "/pilot.webmanifest";
      document.head.appendChild(manifest);
    }
    const check = async () => {
      const d = device();
      if (
        d &&
        (d.owner !== owner ||
          !("Notification" in window) ||
          Notification.permission !== "granted")
      )
        await unlink(d.owner === owner ? getToken() : null);
      if (!active) return;
      try {
        const result = await call<Feed>(undefined, "?bell=1");
        if (active) feed(result);
      } catch {
        if (active) feed(undefined);
      }
    };
    const receive = (e: MessageEvent) => {
      if (e.data?.type === "pse-update") notify();
    };
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) set(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") set(false);
    };
    const logout = () => unlink(getToken());
    Object.assign(window, { pseUnlink: logout });
    const sync = (e: StorageEvent) => {
      if (e.key === "palata_access_token" && e.oldValue !== e.newValue)
        location.reload();
    };
    window.addEventListener("storage", sync);
    document.addEventListener("click", close);
    document.addEventListener("keydown", escape);
    window.addEventListener("pse-update", check);
    window.addEventListener("focus", check);
    navigator.serviceWorker?.addEventListener("message", receive);
    void check();
    const timer = setInterval(() => {
      if (!document.hidden) void check();
    }, 20000);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("storage", sync);
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("pse-update", check);
      window.removeEventListener("focus", check);
      navigator.serviceWorker?.removeEventListener("message", receive);
    };
  }, [owner]);
  return (
    <div className="pse-bell" ref={ref}>
      <button
        aria-label={"Уведомления, непрочитанных " + (data?.unread ?? 0)}
        aria-expanded={open}
        onClick={() => {
          set(!open);
          notify();
        }}
      >
        <Bell size={22} />
        {!!data?.unread && (
          <span>{data.unread > 99 ? "99+" : data.unread}</span>
        )}
      </button>
      {open && (
        <div>
          <strong>Уведомления</strong>
          {!data ? (
            <p>Загружаем уведомления…</p>
          ) : !data.alerts.length ? (
            <p>Уведомлений пока нет</p>
          ) : (
            data.alerts.map((n) => (
              <a key={n.id} href={noticeUrl(n.id)}>
                {!n.opened && <b>● </b>}
                {n.title}
              </a>
            ))
          )}
          <a href="/pilot?tab=messages">
            <strong>Открыть все</strong>
          </a>
        </div>
      )}
    </div>
  );
}
