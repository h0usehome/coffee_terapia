// Терапия: серверная часть кофейни. Все запросы приходят из Telegram Mini App,
// личность гостя подтверждается подписью initData (токен бота хранится в секрете BOT_TOKEN).
import { createClient } from "npm:@supabase/supabase-js@2";
import { verifyInitData } from "./auth.ts";

const BOT = (Deno.env.get("BOT_TOKEN") ?? "").trim();
const ADMIN_IDS = (Deno.env.get("ADMIN_IDS") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const CODE_TTL_SEC = 120; // сколько живёт QR баристы
const COOLDOWN_SEC = 300; // не чаще одной кружки в 5 минут по QR/коду с чека
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (error: string, status = 200) => json({ error }, status);

async function staffInfo(id: number) {
  if (ADMIN_IDS.includes(String(id))) return { staff: true, configured: true };
  const { data } = await sb.from("terapia_staff").select("user_id").eq("user_id", id).maybeSingle();
  if (data) return { staff: true, configured: true };
  if (ADMIN_IDS.length) return { staff: false, configured: true };
  const { count } = await sb.from("terapia_staff").select("user_id", { count: "exact", head: true });
  return { staff: false, configured: (count ?? 0) > 0 };
}

const minskDate = (iso: string) => new Date(iso).toLocaleDateString("sv-SE", { timeZone: "Europe/Minsk" });

async function me(id: number, s: { staff: boolean; configured: boolean }) {
  const { data, count } = await sb
    .from("terapia_visits")
    .select("created_at", { count: "exact" })
    .eq("user_id", id)
    .order("created_at", { ascending: false })
    .limit(1000);
  const rows = data ?? [];
  const visits = [...new Set(rows.map((r) => minskDate(r.created_at)))].reverse();
  const hist = rows.slice(0, 20).map((r) => ({ d: minskDate(r.created_at), n: "Кружка добавлена" }));
  return { cups: count ?? rows.length, visits, hist, staff: s.staff, staffConfigured: s.configured };
}

async function contentState(uid: number) {
  const [{ data: rows }, { data: bk }] = await Promise.all([
    sb.from("terapia_content").select("key,data"),
    sb.from("terapia_bookings").select("event_id,seat,user_id").limit(5000),
  ]);
  const content: Record<string, unknown> = {};
  for (const r of rows ?? []) content[r.key] = r.data;
  const others: Record<string, string[]> = {};
  const mine: Record<string, string[]> = {};
  for (const b of bk ?? []) {
    const t = b.user_id === uid ? mine : others;
    (t[b.event_id] ??= []).push(b.seat);
  }
  return { content, others, mine };
}

function randomCode() {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return "TR-" + [...b].map((x) => ALPHABET[x % ALPHABET.length]).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("POST only", 405);
  if (!BOT) return fail("Сервер ещё не настроен", 503);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return fail("Неверный запрос", 400);
  }

  const user = await verifyInitData(String(body.initData ?? ""), BOT);
  if (!user) return fail("Откройте приложение через Telegram", 401);

  await sb.from("terapia_guests").upsert({
    user_id: user.id,
    first_name: user.first_name ?? null,
    username: user.username ?? null,
    last_seen: new Date().toISOString(),
  });
  const s = await staffInfo(user.id);

  if (body.action === "me") return json({ me: await me(user.id, s) });

  if (body.action === "redeem") {
    const code = String(body.code ?? "").replace(/\s+/g, "").toUpperCase();
    if (!code) return fail("Введите код с чека");
    if (code.length > 40) return fail("Код не найден. Проверьте и попробуйте снова");
    const { data: row } = await sb.from("terapia_codes").select("*").eq("code", code).maybeSingle();
    if (!row) return fail("Код не найден. Проверьте и попробуйте снова");
    const now = new Date();

    if (!row.reusable) {
      if (row.used_at) return fail("Этот код уже использован");
      if (row.expires_at && new Date(row.expires_at) < now) {
        return fail("Срок действия кода истёк. Попросите бариста показать новый QR");
      }
      const since = new Date(now.getTime() - COOLDOWN_SEC * 1000).toISOString();
      const { count } = await sb
        .from("terapia_visits")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .like("code", "TR-%")
        .gt("created_at", since);
      if ((count ?? 0) > 0) return fail("Кружка уже добавлена недавно. Следующую можно добавить через несколько минут");
      // Атомарно «сжигаем» код: второй гость с тем же кодом получит отказ
      const { data: claimed } = await sb
        .from("terapia_codes")
        .update({ used_by: user.id, used_at: now.toISOString() })
        .eq("code", code)
        .is("used_at", null)
        .select()
        .maybeSingle();
      if (!claimed) return fail("Этот код уже использован");
    }

    const { error } = await sb.from("terapia_visits").insert({ user_id: user.id, code });
    if (error) {
      if (!row.reusable) await sb.from("terapia_codes").update({ used_by: null, used_at: null }).eq("code", code);
      return fail("Не удалось сохранить кружку. Попробуйте ещё раз");
    }
    return json({ me: await me(user.id, s) });
  }

  if (body.action === "newcode") {
    if (!s.staff) return fail("Нет доступа", 403);
    const now = new Date();
    const code = randomCode();
    const expires = new Date(now.getTime() + CODE_TTL_SEC * 1000).toISOString();
    const { error } = await sb.from("terapia_codes").insert({ code, created_by: user.id, expires_at: expires });
    if (error) return fail("Не удалось создать код. Попробуйте ещё раз");
    // Чистим старые неиспользованные коды
    await sb.from("terapia_codes").delete().eq("reusable", false).lt("expires_at", new Date(now.getTime() - 86400_000).toISOString());
    return json({ code, expires_at: expires });
  }

  if (body.action === "content") return json(await contentState(user.id));

  if (body.action === "book") {
    const eid = String(body.event_id ?? "");
    const seats = [...new Set((Array.isArray(body.seats) ? body.seats : []).map(String))];
    if (!seats.length || seats.length > 8 || !seats.every((x) => /^\d{1,2}[A-Z]$/.test(x))) return fail("Неверный выбор мест");
    const { data: result, error } = await sb.rpc("terapia_book_event", {
      p_event_id: eid,
      p_user_id: user.id,
      p_seats: seats,
    });
    if (error) return fail("Не удалось сохранить запись");
    switch (result) {
      case "ok":
        break;
      case "not_found":
        return fail("Вечер не найден");
      case "direct_only":
        return fail("На это мероприятие можно записаться только через Instagram Direct");
      case "ended":
        return fail("Мероприятие завершено");
      case "full":
        return fail("На этот вечер мест нет");
      case "taken":
        return json({ error: "Одно из мест уже занято. Выберите другое", ...(await contentState(user.id)) });
      case "invalid_seats":
        return fail("Неверный выбор мест");
      default:
        return fail("Не удалось сохранить запись");
    }
    return json(await contentState(user.id));
  }

  if (body.action === "adminbookings") {
    if (!s.staff) return fail("Нет доступа", 403);
    const { data: bk } = await sb.from("terapia_bookings").select("event_id,seat,user_id").limit(5000);
    const ids = [...new Set((bk ?? []).map((b) => b.user_id))];
    const { data: gs } = ids.length
      ? await sb.from("terapia_guests").select("user_id,first_name,username").in("user_id", ids)
      : { data: [] as any[] };
    const info = new Map((gs ?? []).map((g: any) => [g.user_id, g]));
    const groups = new Map<string, any>();
    for (const b of bk ?? []) {
      const k = b.event_id + "|" + b.user_id;
      if (!groups.has(k)) {
        const g: any = info.get(b.user_id);
        groups.set(k, { event_id: b.event_id, user_id: b.user_id, name: g?.first_name ?? null, username: g?.username ?? null, seats: [] as string[] });
      }
      groups.get(k).seats.push(b.seat);
    }
    return json({ rows: [...groups.values()] });
  }

  if (body.action === "cancel") {
    await sb.from("terapia_bookings").delete().eq("event_id", String(body.event_id ?? "")).eq("user_id", user.id);
    return json(await contentState(user.id));
  }

  if (body.action === "cancelall") {
    await sb.from("terapia_bookings").delete().eq("user_id", user.id);
    return json(await contentState(user.id));
  }

  if (body.action === "setcontent") {
    if (!s.staff) return fail("Нет доступа", 403);
    const key = String(body.key ?? "");
    if (!["news", "events", "menu"].includes(key)) return fail("Неверный раздел");
    const d = body.data;
    if (key === "menu" ? !d || typeof d !== "object" || Array.isArray(d) : !Array.isArray(d)) return fail("Неверные данные");
    if (JSON.stringify(d).length > 1_500_000) return fail("Слишком много данных");
    const { error } = await sb.from("terapia_content").upsert({ key, data: d, updated_by: user.id, updated_at: new Date().toISOString() });
    if (error) return fail("Не удалось сохранить");
    return json({ ok: true });
  }

  if (body.action === "upload") {
    if (!s.staff) return fail("Нет доступа", 403);
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image ?? ""));
    if (!m || m[2].length > 2_000_000) return fail("Фото не подошло");
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    const ext = m[1] === "jpeg" ? "jpg" : m[1];
    const path = `img/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
    const { error } = await sb.storage.from("terapia").upload(path, bytes, { contentType: "image/" + m[1], upsert: false });
    if (error) return fail("Не удалось загрузить фото");
    return json({ url: sb.storage.from("terapia").getPublicUrl(path).data.publicUrl });
  }

  return fail("Неизвестное действие", 400);
});
