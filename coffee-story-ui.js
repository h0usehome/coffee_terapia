const StoryUI = (() => {
  const { catalog, categories, settings, greetings, festive, periodAt, themeAt } = COFFEE_STORY;
  const art = (index, css = "") => `<span class="ct-art ${css}" aria-hidden="true" style="--x:${index % 6 * 20}%;--y:${Math.floor(index / 6) * 20}%"></span>`;
  const chevron = '<span class="ct-chevron" aria-hidden="true"></span>';
  const tracks = { exact: "на своём месте", near: "в другом месте", absent: "нет свободного совпадения" };
  const symbols = { exact: "●", near: "↔", absent: "–" };
  const keyboard = ["ЙЦУКЕНГШЩЗХЪ", "ФЫВАПРОЛДЖЭЁ", "ЯЧСМИТЬБЮ"];
  let state = null;
  let gameInput = "";
  let gameError = "";
  let category = "all";
  let pending = false;
  let collectionError = "";
  let requestNumber = 0;
  let appliedNumber = 0;
  let greeting;
  let modalId = "";
  let modalTrigger;
  let collectionParent = null;
  const today = () => EventRules.dayAt(Date.now());
  const theme = () => themeAt(today());
  const activeCatalog = () => catalog.filter(card => state ? Object.hasOwn(state.progress, card.id) : !["christmas", "anniversary"].includes(card.id));
  const game = () => state?.game?.day === today() ? state.game : null;
  const cardState = (id) => state?.cards[id];
  const unseen = () => Object.keys(state?.cards ?? {}).filter(id => state.cards[id].unseen);
  const count = () => Object.keys(state?.cards ?? {}).length;
  const progress = (n, total) => `<progress class="ct-progress" max="${total}" value="${n}" aria-label="Собрано ${n} из ${total}"></progress>`;
  const begin = () => ++requestNumber;
  function receive(next, number) {
    if (!next?.game) return;
    const hasRevision = next.revision != null && state?.revision != null;
    if (hasRevision ? next.revision < state.revision : number < appliedNumber) return;
    appliedNumber = Math.max(number, appliedNumber);
    if (state?.game?.day !== next.game.day) gameInput = gameError = "";
    state = next;
  }

  function hero() {
    const period = periodAt(new Date());
    const seasonal = theme() === "christmas";
    if (greeting?.period !== period || greeting?.seasonal !== seasonal) {
      const list = seasonal ? [...greetings[period], festive[period]] : greetings[period];
      const key = "terapia-greeting-" + period;
      const previous = LS.g(key, null);
      const choices = list.filter(([title]) => title !== previous);
      const pair = choices[Math.floor(Math.random() * choices.length)];
      greeting = { period, seasonal, pair };
      LS.s(key, pair[0]);
    }
    const [title, subtitle] = greeting.pair;
    return `<header class="ct-greeting"><div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div>${achievementLink()}</header>`;
  }

  function summary() {
    const total = activeCatalog().length;
    const n = count();
    return `<button class="ct-card ct-story-link" data-story="collection">${art(theme() === "christmas" ? 12 : 7, "ct-summary-art")}<span class="ct-story-copy"><strong>Наша история</strong><span>Твои привычки, достижения и особенные моменты в Coffee Terapia</span>${
      state ? `<span class="ct-meter">${progress(n, total)}<b>${n} / ${total}</b></span>` : ""
    }</span>${chevron}</button>`;
  }

  function notice(onlyGrouped = false) {
    const ids = unseen();
    if (onlyGrouped && !state?.historical && ids.length < 2) return "";
    if (!state?.historical && !ids.length) return "";
    return `<div class="ct-notice"><b>${ids.length ? "Новые открытки в коллекции" : "Твоя коллекция уже открыта"}</b><button class="ch" data-story="collection">Посмотреть</button></div>`;
  }

  function achievementLink() {
    return `<button class="ct-achievements" data-story="collection" aria-label="Открыть достижения" title="Достижения">${art(7)}</button>`;
  }
  function wordSummary() {
    const daily = game();
    const hint = daily?.finished ? "Сегодняшняя партия завершена" : daily?.eligible ? "Угадай слово из пяти букв" : "Откроется после сегодняшней кружки";
    return `<button class="ct-card ct-word-link" data-story="game">${art(35)}<span><strong>Слово дня</strong><span>${hint}</span></span>${chevron}</button>`;

  }

  const heading = (title) => `<div class="ct-heading-row"><button class="ch ib" data-act="back" aria-label="Назад">${
    ic('<path d="M15 5l-7 7 7 7"/>')
  }</button><h1 class="ct-heading">${title}</h1></div>`;

  function collection() {
    const total = activeCatalog().length;
    const cards = category === "all" ? catalog : catalog.filter(card => card.category === category);
    return `${heading("Наша история")}<section class="ct-story-head">${art(0)}<div><p>Твои привычки, достижения и особенные моменты в Coffee Terapia.</p>${
      state ? `<b>${count()} из ${total} достижений</b>${progress(count(), total)}` :
        `<span class="m">${inTg ? (collectionError || "Загружаем коллекцию…") : "Персональная коллекция доступна внутри Telegram."}</span>`
    }</div></section>
    ${state?.historical ? '<p class="ct-notice">Мы добавили открытки за визиты, которые сохранились в твоей истории.</p>' : ""}
    <div class="ct-filters" role="group" aria-label="Категории достижений">${Object.entries(categories).map(([id, label]) =>
      `<button class="ch" data-story="filter" data-value="${id}" aria-pressed="${id === category}">${label}</button>`
    ).join("")}</div>
    <div class="ct-grid">${cards.map(card => {
      const unlocked = cardState(card.id);
      const value = state?.progress[card.id];
      return `<button class="ct-tile ${unlocked ? "ct-unlocked" : ""}" data-story="detail" data-value="${card.id}">
        ${art(card.art)}${unlocked ? '<span class="ct-tick" aria-label="Получено">✓</span>' : ""}
        <strong>${esc(card.title)}</strong><small>${esc(card.condition)}</small>
        ${!unlocked && value != null && card.target > 1 ? `<span class="ct-meter">${progress(value, card.target)}<small>${value} / ${card.target}</small></span>` : ""}
      </button>`;
    }).join("")}</div>`;
  }

  function postcard(card, mode) {
    if (!card) return "";
    const unlocked = cardState(card.id);
    const value = state?.progress[card.id];
    const condition = card.id === "cup-100" && unlocked ? "Уже 100 кружек вместе." : card.condition;
    return `<article class="ct-postcard" data-open="${card.id}">
      <button data-story="close" class="ct-close" aria-label="Закрыть">×</button>
      <div class="ct-postmark">Coffee Terapia</div>
      ${mode === "new" ? '<p class="ct-posttype">Новое достижение</p>' : ""}
      ${art(card.art, unlocked ? "" : "ct-muted-art")}
      <h2 id="ct-dialog-title">${esc(card.title)}</h2>
      <p class="ct-condition">${esc(condition)}</p>
      ${unlocked ? `<p class="ct-message">${esc(card.message)}</p><p class="ct-sign">С теплом, твоя Terapia ♡</p>` :
        value == null ? '<p>Пока нет подтверждённых данных для этого достижения.</p>' :
          `<div class="ct-meter">${progress(value, card.target)}<span>${value} / ${card.target}</span></div>`}
      ${mode === "new" ? '<button class="bt ct-primary" data-story="modal-collection">В коллекцию</button>' : ""}
    </article>`;
  }

  function showPostcard(id, mode, trigger) {
    const card = catalog.find(item => item.id === id);
    const dialog = $("#ct-dialog");
    if (!card || dialog.open) return;
    modalId = id;
    modalTrigger = trigger;
    dialog.innerHTML = postcard(card, mode);
    dialog.showModal();
    if (inTg) tg.BackButton.show();
  }

  function closePostcard() {
    const dialog = $("#ct-dialog");
    if (dialog.open) dialog.close();
  }

  function showNew() {
    const ids = unseen();
    if (!state?.historical && ids.length === 1 && !$("#ct-dialog").open) showPostcard(ids[0], "new", document.activeElement);
  }

  function gameScreen() {
    const daily = game();
    const markup = daily?.eligible || daily?.attempts?.length ? `
      <div class="ct-board" role="group" aria-label="Игровое поле, шесть попыток по пять букв">${Array.from({ length: 6 }, (_, row) => {
        const attempt = daily.attempts[row];
        const letters = attempt?.guess ?? (row === daily.attempts.length && !daily.finished ? gameInput : "");
        return Array.from({ length: 5 }, (_, column) => {
          const mark = attempt?.marks[column];
          return `<span class="ct-letter ${mark || ""}" role="img" aria-label="${letters[column] || "Пусто"}${mark ? ", " + tracks[mark] : ""}">
            ${letters[column] || ""}${mark ? `<small aria-hidden="true">${symbols[mark]}</small>` : ""}</span>`;
        }).join("");
      }).join("")}</div>
      ${daily.finished ? `<div class="ct-card ct-result" role="status"><strong>${daily.won ? "Слово угадано!" : "На сегодня всё. До завтра!"}</strong><span>Слово дня — <b>${esc(daily.answer)}</b></span><button class="bt ct-primary" data-story="share">Поделиться в Telegram</button></div>` :
      daily.eligible ? `<div class="ct-keys" aria-label="Русская клавиатура">${keyboard.map((row, i) => `<div class="ct-key-row">${[...row].map(letter => `
        <button data-story="letter" data-value="${letter}" ${pending ? "disabled" : ""}>${letter}</button>`).join("")}
        ${i === 2 ? `<button data-story="erase" aria-label="Удалить букву" ${pending ? "disabled" : ""}>⌫</button>` : ""}</div>`).join("")}</div>
        <button class="bt ct-primary" data-story="guess" ${gameInput.length < 5 || pending ? "disabled" : ""}>${pending ? "Проверяем…" : "Проверить слово"}</button>` :
        '<p class="ct-notice">Чтобы продолжить игру, добавь подтверждённую кружку за сегодня.</p>'}` :
      `<div class="ct-card ct-game-intro">${art(35)}<strong>Сегодняшнее слово уже ждёт тебя</strong><p>${inTg ?
        (daily ? "Добавь подтверждённую кружку за сегодня, чтобы сыграть." : "Загружаем игру…") :
        "Игра открывается в Telegram после первой подтверждённой кружки за день."}</p>${daily ?
          '<button class="bt ct-primary" data-sub="code">Добавить кружку</button>' : ""}</div>`;
    return `${heading("Слово дня")}${notice(true)}<p class="ct-rules">Угадай слово из пяти букв за шесть попыток. Новое слово появляется в полночь по Минску.</p>
      <div class="ct-legend" aria-label="Обозначения в игре"><span class="exact">● На месте</span><span class="near">↔ Есть в слове</span><span class="absent">– Нет совпадения</span></div>
      ${markup}<p class="ct-game-error" role="status" ${gameError ? "" : "hidden"}>${esc(gameError)}</p>
      ${daily ? `<p class="ct-game-stats"><span>Сыграно: <b>${daily.played}</b></span><span>Побед: <b>${daily.wins}</b></span></p>` : ""}
      ${daily?.history?.length ? `<details class="ct-card ct-game-history"><summary>Предыдущие игры</summary><ul>${
        daily.history.map(row => `<li><time datetime="${esc(row.day)}">${esc(row.day)}</time><span>${
          row.won ? `Победа за ${row.tries} ${pl(row.tries, ["попытку", "попытки", "попыток"])}` : row.tries >= 6 ? "Слово не угадано" : "Игра не завершена"
        }</span></li>`).join("")
      }</ul></details>` : ""}`;
  }

  async function refresh(action = "story", extra) {
    if (!inTg) return null;
    const number = begin();
    const payload = await api(action, extra);
    if (payload.error) throw new Error(payload.error);
    receive(payload.story, number);
    return payload.story;
  }

  function openCollection() {
    category = "all";
    collectionError = "";
    if (S.sub !== "story") collectionParent = S.sub;
    S.sub = "story";
    render();
    const cards = [...unseen(), ...(state?.historical ? ["historical"] : [])];
    refresh(cards.length ? "story_ack" : "story", cards.length ? { cards } : undefined)
      .then(() => { if (S.sub === "story") render(); })
      .catch(error => { if (S.sub === "story") { collectionError = "Не удалось загрузить коллекцию. Открой её ещё раз."; render(); if (state) toast(error.message); } });
  }

  function openGame() {
    S.sub = "word";
    gameError = "";
    render();
    refresh().then(() => { if (S.sub === "word") render(); })
      .catch(() => { if (S.sub === "word") { gameError = "Не удалось загрузить игру. Открой её ещё раз."; render(); } });
  }

  function updateInput(value, focus) {
    gameInput = value;
    gameError = "";
    render();
    if (focus) {
      const same = [...document.querySelectorAll("[data-story]")].find(node =>
        node.dataset.story === focus.dataset.story && node.dataset.value === focus.dataset.value);
      same?.focus({ preventScroll: true });
    }
  }

  async function submitGuess() {
    const daily = game();
    if (pending || !daily?.eligible || daily.finished || gameInput.length !== 5) return;
    pending = true;
    gameError = "";
    render();
    try {
      const result = await refresh("word_guess", { guess: gameInput, day: daily.day, turn: daily.attempts.length });
      gameError = result?.game?.error || "";
      if (!gameError || daily.day !== result?.game?.day || daily.attempts.length !== result?.game?.attempts.length) gameInput = "";
    } catch (error) {
      gameError = error.message || "Не удалось проверить слово. Попробуй ещё раз.";
    } finally {
      pending = false;
      if (S.sub === "word") {
        render();
        if (!gameError && game()?.won) showNew();
      }
    }
  }

  function share() {
    const daily = game();
    if (!daily?.finished) return;
    const icons = { exact: "🟩", near: "🟨", absent: "⬜" };
    const result = daily.attempts.map(row => row.marks.map(mark => icons[mark]).join("")).join("\n");
    const text = `Coffee Terapia · Слово дня ${daily.day}\n${daily.won ? daily.attempts.length : "×"}/6\n${result}`;
    const url = "https://t.me/share/url?url=" + encodeURIComponent(location.origin + location.pathname) + "&text=" + encodeURIComponent(text);
    if (inTg && tg.openTelegramLink) tg.openTelegramLink(url);
    else open(url);
  }

  function handle(target) {
    const { story, value } = target.dataset;
    switch (story) {
      case "collection": openCollection(); break;
      case "game": openGame(); break;
      case "filter":
        category = value;
        render();
        [...document.querySelectorAll('[data-story="filter"]')].find(node => node.dataset.value === value)?.focus({ preventScroll: true });
        break;
      case "detail": showPostcard(value, "detail", target); break;
      case "close": closePostcard(); break;
      case "modal-collection": closePostcard(); openCollection(); break;
      case "letter": if (gameInput.length < 5) updateInput(gameInput + value, target); break;
      case "erase": updateInput(gameInput.slice(0, -1), target); break;
      case "guess": submitGuess(); break;
      case "share": share(); break;
    }
  }

  function mount() {
    const dialog = $("#ct-dialog");
    dialog.addEventListener("click", event => { if (event.target === dialog) closePostcard(); });
    dialog.addEventListener("close", () => {
      const id = modalId;
      modalId = "";
      if (inTg && !S.sub) tg.BackButton.hide();
      if (modalTrigger?.isConnected) modalTrigger.focus({ preventScroll: true });
      if (cardState(id)?.unseen) refresh("story_ack", { cards: [id] }).then(softRender).catch(() => {});
    });
    document.addEventListener("click", event => {
      const control = event.target.closest("[data-story]");
      if (control) handle(control);
    });
    document.addEventListener("keydown", event => {
      const daily = game();
      if (S.sub !== "word" || pending || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
          dialog.open || !daily?.eligible || daily.finished) return;
      const letter = event.key.toUpperCase();
      if (/^[А-ЯЁ]$/u.test(letter) && gameInput.length < 5) updateInput(gameInput + letter, document.activeElement);
      if (event.key === "Backspace") {
        event.preventDefault();
        updateInput(gameInput.slice(0, -1), document.activeElement);
      }
      if (event.key === "Enter" && !event.target.closest?.("button")) submitGuess();
    });
  }

  return { active: () => settings.snow && theme() === "christmas", theme, begin, receive, hero, summary, notice,
    wordSummary, collection, gameScreen, mount, showNew, closePostcard, collectionParent: () => collectionParent };
})();
