// Терапия: серверная часть кофейни. Все запросы приходят из Telegram Mini App,
// личность гостя подтверждается подписью initData (токен бота хранится в секрете BOT_TOKEN).
import { createClient } from "npm:@supabase/supabase-js@2";
import { verifyInitData } from "./auth.ts";
import { acceptedGuess, dailySchedule, minskDay } from "./words.ts";

const BOT = (Deno.env.get("BOT_TOKEN") ?? "").trim();
const ADMIN_IDS = (Deno.env.get("ADMIN_IDS") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const CODE_TTL_SEC = 120; // сколько живёт QR баристы
const answerFor = dailySchedule(Deno.env.get("TERAPIA_WORD_SEED")?.trim() || BOT || "unconfigured");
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
    .is("voided_at", null)
    .order("created_at", { ascending: false })
    .limit(1000);
  const rows = data ?? [];
  const visits = [...new Set(rows.map((r) => minskDate(r.created_at)))].reverse();
  const hist = rows.slice(0, 20).map((r) => ({ d: minskDate(r.created_at), n: "Кружка добавлена" }));
  return { cups: count ?? rows.length, visits, hist, staff: s.staff, staffConfigured: s.configured };
}

async function story(
  userId: number,
  options: { day?: string; guess?: string; turn?: number; ack?: string[] } = {},
) {
  const answer = await answerFor;
  for (let retry = 0; retry < 2; retry++) {
    const today = minskDay();
    const { data, error } = await sb.rpc("terapia_story_state", {
      p_user_id: userId, p_day: today, p_answer: answer(today),
      p_ack: options.ack ?? [],
      p_guess: options.day === today ? options.guess ?? null : null,
      p_turn: options.turn ?? null,
    });
    if (error) {
      console.error("terapia_story_state", error.code);
      return null;
    }
    if (data?.retry) continue;
    if (data && options.guess && options.day !== today) data.game.error = "Уже наступил новый день";
    return data;
  }
  return null;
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

  if (body.action === "me") {
    const [person, collection] = await Promise.all([me(user.id, s), story(user.id)]);
    return json({ me: person, story: collection });
  }

  if (body.action === "story" || body.action === "story_ack") {
    const ack = body.action === "story_ack" && Array.isArray(body.cards)
      ? body.cards.filter((id: unknown) => typeof id === "string" && /^[a-z0-9-]{1,24}$/.test(id)).slice(0, 32)
      : [];
    const collection = await story(user.id, { ack });
    return collection ? json({ story: collection }) : fail("Коллекция временно недоступна", 503);
  }

  if (body.action === "word_guess") {
    const guess = acceptedGuess(body.guess);
    if (!guess) return fail("Этого слова нет в словаре. Попытка сохранена");
    if (typeof body.day !== "string" || !Number.isInteger(body.turn) || body.turn < 0 || body.turn > 5) {
      return fail("Обновите игру и попробуйте снова", 400);
    }
    const collection = await story(user.id, { day: body.day, guess, turn: body.turn });
    return collection ? json({ story: collection }) : fail("Игра временно недоступна", 503);
  }

  if (body.action === "redeem") {
    const code = String(body.code ?? "").replace(/\s+/g, "").toUpperCase();
    if (!code) return fail("Введите код с чека");
    if (code.length > 40) return fail("Код не найден. Проверьте и попробуйте снова");
    await story(user.id);
    const { data: status, error } = await sb.rpc("terapia_redeem_cup", { p_user_id: user.id, p_code: code });
    if (error) return fail("Не удалось сохранить кружку. Попробуйте ещё раз");
    switch (status) {
      case "missing": return fail("Код не найден. Проверьте и попробуйте снова");
      case "used": return fail("Этот код уже использован");
      case "expired": return fail("Срок действия кода истёк. Попросите бариста показать новый QR");
      case "cooldown": return fail("Кружка уже добавлена недавно. Следующую можно добавить через несколько минут");
      case "ok": break;
      default: return fail("Не удалось сохранить кружку. Попробуйте ещё раз");
    }
    const [person, collection] = await Promise.all([me(user.id, s), story(user.id)]);
    return json({ me: person, story: collection });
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

  if (body.action === "event_qr" || body.action === "event_checkin") {
    const eventId = body.event_id;
    if (typeof eventId !== "string" || !eventId.length || eventId.length > 120) return fail("Мероприятие не найдено", 400);
    if (body.action === "event_qr") {
      if (!s.staff) return fail("Нет доступа", 403);
      const code = "EV-" + randomCode().slice(3) + randomCode().slice(3);
      const { data, error } = await sb.rpc("terapia_issue_event_qr", { p_event_id: eventId, p_code: code });
      if (error) return fail("Не удалось создать QR. Попробуйте ещё раз", 503);
      return data ? json({ code, expires_at: data }) : fail("Подтверждение посещения сейчас закрыто");
    }
    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    if (!/^EV-[A-Z0-9]{12}$/.test(code)) return fail("Проверьте код с экрана сотрудника");
    await story(user.id);
    const { data, error } = await sb.rpc("terapia_confirm_attendance", {
      p_user_id: user.id, p_event_id: eventId, p_code: code,
    });
    if (error) return fail("Не удалось сохранить визит. Попробуйте ещё раз", 503);
    if (data === "closed") return fail("Подтверждение посещения сейчас закрыто");
    if (data === "invalid") return fail("QR устарел или относится к другому событию. Попросите сотрудника показать новый код");
    if (data !== "ok" && data !== "already") return fail("Не удалось сохранить визит");
    return json({ attendance: data, story: await story(user.id) });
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
