/* Календарь кофейни. Время из афиши всегда местное. */
const EventRules = (() => {
  const timeZone = "Europe/Minsk";
  const localParts = new Intl.DateTimeFormat("sv-SE", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  });
  const validTime = value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value || "");
  const wallClock = now => {
    const parts = Object.fromEntries(localParts.formatToParts(now).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  };
  const dayAt = now => wallClock(now).slice(0, 10);
  const localInstant = (date, time) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !validTime(time)) return NaN;
    const wallTime = Date.parse(date + "T" + time + ":00Z");
    if (!Number.isFinite(wallTime) || new Date(wallTime).toISOString().slice(0, 10) !== date) return NaN;
    const observed = Date.parse(wallClock(wallTime) + "Z");
    return wallTime + (wallTime - observed);
  };
  const nextDay = date => new Date(Date.parse(date + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
  const bounds = e => {
    const midnight = localInstant(e.date, "00:00");
    if (!Number.isFinite(midnight)) return {start: Infinity, end: -Infinity};
    const start = localInstant(e.date, e.time);
    const explicitEnd = localInstant(e.endDate || e.date, e.endTime);
    const minutes = Number(e.durationMinutes);
    const end = explicitEnd > (Number.isFinite(start) ? start : midnight) ? explicitEnd
      : Number.isFinite(start) && Number.isFinite(minutes) && minutes > 0 ? start + minutes * 60000
      : localInstant(nextDay(e.date), "00:00");
    return {start, end};
  };
  const status = (e, now = Date.now()) => {
    const {start, end} = bounds(e);
    if (now >= end) return "ended";
    return now >= start ? "live" : "upcoming";
  };
  const bookingMethod = e => e.booking || (e.kind ? "" : "app");
  const canBook = (e, now) => !!e && !e.hidden && bookingMethod(e) === "app"
    && (!e.kind || e.kind === "music") && status(e, now) !== "ended";
  const checkIn = (e, now = Date.now()) => {
    const { start, end } = bounds(e);
    const opens = Number.isFinite(start) ? start - 3600000 : localInstant(e.date, "00:00");
    return !e.hidden && now >= opens && now < end;
  };
  const compare = (a, b) => a.date.localeCompare(b.date)
    || (validTime(a.time) ? a.time : "24:00").localeCompare(validTime(b.time) ? b.time : "24:00");
  return {validTime, dayAt, localInstant, bounds, status, bookingMethod, canBook, checkIn, compare};
})();
