// Посредник: страница методички -> этот Worker -> Telegram.
// Нужен, потому что api.telegram.org из России без VPN не открывается.
// Секреты Worker'а: TG_TOKEN, TG_CHAT (в коде их нет).

const ALLOWED_ORIGINS = [
  "https://daniilnadyrov4312-boop.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];
const LIMIT_PER_MIN = 10; // замечаний в минуту с одного IP (в пределах одного экземпляра)
const hits = new Map();

function cors(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

function tooMany(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60000);
  list.push(now);
  hits.set(ip, list);
  return list.length > LIMIT_PER_MIN;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const h = cors(origin);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    if (request.method !== "POST") return new Response("ok", { headers: h });
    if (!ALLOWED_ORIGINS.includes(origin)) return json({ ok: false, error: "origin" }, 403, h);

    const ip = request.headers.get("CF-Connecting-IP") || "?";
    if (tooMany(ip)) return json({ ok: false, error: "rate" }, 429, h);

    let d;
    try {
      d = await request.json();
    } catch {
      return json({ ok: false, error: "json" }, 400, h);
    }

    const page = parseInt(d.page, 10);
    const comment = String(d.comment || "").trim().slice(0, 3000);
    const name = String(d.name || "").trim().slice(0, 100);
    let quote = String(d.quote || "").trim().slice(0, 500);
    if (!comment) return json({ ok: false, error: "empty" }, 400, h);

    const when = new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
    const build = (q) =>
      (Number.isFinite(page) && page > 0 ? `#стр${page}\n` : "") +
      (q ? `<blockquote>${esc(q)}</blockquote>\n` : "") +
      `💬 ${esc(comment)}\n👤 ${esc(name || "без имени")} · ${when}`;

    let text = build(quote);
    while (text.length > 4000 && quote.length > 0) {
      quote = quote.slice(0, Math.max(0, quote.length - 100));
      text = build(quote);
    }

    const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TG_CHAT, text, parse_mode: "HTML" }),
    });
    const tg = await r.json().catch(() => ({}));
    if (!r.ok || !tg.ok) return json({ ok: false, error: "telegram" }, 502, h);
    return json({ ok: true }, 200, h);
  },
};
