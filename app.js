import {
  findEpisode,
  formatDuration,
  getLabels,
  nextEpisode,
  parseEpisode,
  selectEpisodes,
  withReadingCards,
} from "./episodes.js";

const SDK_URL = "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";
const SDK_TIMEOUT_MS = 15000;
// Chromecast downloads the whole MP4 index (several MB) before playback starts
const LOAD_TIMEOUT_MS = 60000;
const POLL_MS = 250;
const MAX_COUNT = 20;
const STATUS_REQUEST_MS = 2000;
// Collections whose title starts with this get a reading card after every episode
const SHORT_EPISODES = "Tập ngắn";

const messageElement = document.querySelector("#message");
const stopButton = document.querySelector("#stop");
const continueButton = document.querySelector("#continue");
// Temporary: shows what the TV reports, to find out how it treats pictures
const debugElement = document.querySelector("#debug");

let castContext = null;
let player = null;
let busy = false;
let cards = [];
// Lessons the child has not reached yet are left out; the first lesson is 3, the last one 80
const FIRST_LESSON = 3;
const LAST_LESSON = 80;
const DEFAULT_MAX_LESSON = 30;

function showMessage(text) {
  messageElement.textContent = text;
}

function refreshButtons() {
  const ready = castContext !== null && !busy;
  document.querySelectorAll(".play").forEach((button) => (button.disabled = !ready));
  // Stays enabled without a session: the video may have been started by another phone
  stopButton.disabled = !castContext || (busy && !castContext.getCurrentSession());
}

// --- Progress, remembered on this phone only ---

function maxCount(collection) {
  return Math.min(MAX_COUNT, collection.episodes.length);
}

function loadProgress(collection) {
  const first = findEpisode(collection.start ?? "", getLabels(collection)) ?? 1;
  try {
    const saved = JSON.parse(localStorage.getItem(`progress:${collection.id}`));
    const savedNext = parseEpisode(String(saved.next), collection.episodes.length) ?? 1;
    // 1 means nothing was played yet, or the collection was finished
    const next = savedNext === 1 ? first : savedNext;
    return { next, count: parseEpisode(String(saved.count), maxCount(collection)) ?? 1 };
  } catch {
    return { next: first, count: 1 };
  }
}

function saveProgress(collection, progress) {
  localStorage.setItem(`progress:${collection.id}`, JSON.stringify(progress));
}

// "off": no reading cards, "after": one after every episode, "start": also before the first one
function loadReadingMode() {
  const saved = localStorage.getItem("reading");
  return saved === "off" || saved === "start" ? saved : "after";
}

function loadMaxLesson() {
  const saved = parseEpisode(localStorage.getItem("maxLesson") ?? "", LAST_LESSON);
  return saved >= FIRST_LESSON ? saved : DEFAULT_MAX_LESSON;
}

function showMaxLesson() {
  document.querySelectorAll(".max-lesson").forEach((input) => {
    input.value = loadMaxLesson();
    input.setAttribute("aria-invalid", "false");
  });
}

function saveMaxLesson(lesson) {
  localStorage.setItem("maxLesson", Math.min(LAST_LESSON, Math.max(FIRST_LESSON, lesson)));
  showMaxLesson();
}

function showReadingMode() {
  const mode = loadReadingMode();
  document.querySelectorAll(".mode").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  });
  document.querySelectorAll(".has-cards .lesson-row").forEach((row) => (row.hidden = mode === "off"));
}

// --- Casting ---

// The list last sent to the TV, if it has reading cards
function loadSentQueue() {
  try {
    return JSON.parse(localStorage.getItem("queue")) ?? [];
  } catch {
    return [];
  }
}

function buildQueue(items) {
  return items.map(({ url, title, card }) => {
    const media = new chrome.cast.media.MediaInfo(card ?? url, card ? "image/png" : "video/mp4");
    media.streamType = card
      ? chrome.cast.media.StreamType.NONE
      : chrome.cast.media.StreamType.BUFFERED;
    media.metadata = new chrome.cast.media.GenericMediaMetadata();
    media.metadata.title = card ? "Bé đọc nhé" : title;
    return new chrome.cast.media.QueueItem(media);
  });
}

// The whole queue is sent at once, so the TV moves on by itself while the phone is locked
function loadQueue(session, episodes) {
  const request = new chrome.cast.media.QueueLoadRequest(buildQueue(episodes));
  return new Promise((resolve, reject) => {
    session.getSessionObj().queueLoad(request, resolve, reject);
  });
}

// The TV reports IDLE while loading, which makes the SDK drop the media object returned by
// queueLoad and create another one later. So always read the session's current object, and
// request the status regularly to make the SDK notice it.
async function waitUntilPlaying(session, loadedMedia) {
  const { PlayerState } = chrome.cast.media;
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  let nextRequest = Date.now() + STATUS_REQUEST_MS;
  while (Date.now() < deadline) {
    if (session.getSessionState() === cast.framework.SessionState.SESSION_ENDED) {
      throw new Error("CANCELLED");
    }
    const current = session.getMediaSession();
    // Compare ids so a previous video that is still playing is not mistaken for this one
    const media = current?.mediaSessionId === loadedMedia.mediaSessionId ? current : loadedMedia;
    if (media.playerState === PlayerState.PLAYING) return;
    if (media.playerState === PlayerState.IDLE && media.idleReason) {
      throw new Error(media.idleReason);
    }
    if (Date.now() >= nextRequest) {
      nextRequest = Date.now() + STATUS_REQUEST_MS;
      loadedMedia.getStatus(null, () => {}, () => {});
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error("LOAD_TIMEOUT");
}

function describeError(error) {
  const code = error?.code ?? error?.message ?? error;
  switch (code) {
    case "cancel":
      return "Chưa chọn TV.";
    case "receiver_unavailable":
      return "Không thấy TV. Kiểm tra TV đã bật và điện thoại cùng Wi-Fi.";
    case "session_error":
      return "Chưa nối được với TV. Chờ vài giây rồi bấm Phát lại.";
    case "CANCELLED":
    case "INTERRUPTED":
      return "Đã dừng.";
    case "LOAD_TIMEOUT":
      return "Phim tải lâu quá. Chờ thêm chút, nếu chưa lên thì bấm Phát lại.";
    default:
      return `Không phát được, thử bấm lại nhé. (${code})`;
  }
}

async function play(items) {
  if (!castContext.getCurrentSession()) {
    showMessage("Chọn TV để phát…");
    await castContext.requestSession();
  }
  // After the last episode only cards are left, so there is no film name to show
  showMessage(items[0].card ? "Đang chuyển thẻ…" : `Đang tải ${items[0].title}… có thể mất tới 1 phút`);
  const session = castContext.getCurrentSession();
  const media = await loadQueue(session, items);
  // Remembered to continue after a card, also when the page was closed in between
  if (items.some((item) => item.card)) localStorage.setItem("queue", JSON.stringify(items));
  else localStorage.removeItem("queue");
  // A picture never "plays" like a video, so the TV accepting the queue is all there is to wait for
  if (!items[0].card) await waitUntilPlaying(session, media);
}

// What the TV is showing, asked from the session because the remote player can miss pictures
function readTv() {
  const session = castContext?.getCurrentSession();
  const media = session?.getMediaSession() ?? null;
  const item = media?.items?.find(({ itemId }) => itemId === media.currentItemId);
  const info = media?.media ?? item?.media ?? player?.mediaInfo ?? null;
  return { session, media, info, type: info?.contentType ?? "" };
}

// The button also shows when a queue with cards was sent and the TV does not say what it is on
function updateContinueButton() {
  const { session, media, type } = readTv();
  const isCard = type.startsWith("image/");
  const unsure = loadSentQueue().length > 0 && !type.startsWith("video/");
  continueButton.hidden = busy || !session || !(isCard || unsure);
  debugElement.textContent = session
    ? `TV: ${type || "?"} · ${media?.playerState ?? "?"} · ${media?.idleReason ?? "-"} · mục ${media?.currentItemId ?? "?"} · ${player?.playerState ?? "?"}`
    : "";
  return Boolean(session) && isCard;
}

function showPlayerState() {
  refreshButtons();
  const showingCard = updateContinueButton();
  if (busy) return;
  const title = player.mediaInfo?.metadata?.title;
  if (showingCard) {
    showMessage("Bé đọc xong thì người lớn bấm Tiếp tục");
  } else if (!player.isConnected) {
    showMessage("Sẵn sàng");
  } else if (player.playerState === chrome.cast.media.PlayerState.PAUSED) {
    showMessage(`Đang tạm dừng: ${title}`);
  } else if (player.isMediaLoaded && title) {
    showMessage(`Đang phát: ${title}`);
  } else {
    showMessage("TV đã kết nối, chưa phát gì");
  }
}

// --- Page ---

// Lists the films of a collection with their names. Choosing one only fills in the number,
// so a wrong tap does not interrupt the TV.
function openFilmList(collection, filmNames, current, onChoose) {
  const dialog = document.createElement("dialog");
  dialog.className = "films";
  dialog.setAttribute("aria-label", `Danh sách phim ${collection.series}`);
  const close = document.createElement("button");
  close.type = "button";
  close.className = "close";
  close.textContent = "Đóng";
  close.addEventListener("click", () => dialog.close());
  const list = document.createElement("ol");
  collection.episodes.forEach((episode, index) => {
    const names = filmNames[episode.title];
    const button = document.createElement("button");
    button.type = "button";
    button.className = "film";
    if (index + 1 === current) button.setAttribute("aria-current", "true");
    const addLine = (className, text, lang) => {
      const line = document.createElement("span");
      line.className = className;
      line.textContent = text;
      if (lang) line.lang = lang;
      button.append(line);
    };
    addLine("film-vi", `${index + 1}. ${names?.vi ?? episode.title}`);
    if (names) addLine("film-ja", names.ja, "ja");
    addLine("film-time", formatDuration([episode]));
    button.addEventListener("click", () => {
      onChoose(index + 1);
      dialog.close();
    });
    const item = document.createElement("li");
    item.append(button);
    list.append(item);
  });
  dialog.append(list, close);
  // A tap outside the list lands on the dialog itself
  dialog.addEventListener("click", (event) => event.target === dialog && dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector("[aria-current]")?.scrollIntoView({ block: "center" });
}

// A tap runs the action once; holding the button repeats it, faster after two seconds
function repeatWhileHeld(button, action) {
  let timer;
  let held = false;
  const stop = () => clearTimeout(timer);

  function repeat(count) {
    // A disabled button gets no pointerup, so the end of the list has to stop the timer
    if (button.disabled) return;
    held = true;
    action();
    timer = setTimeout(repeat, count < 15 ? 130 : 40, count + 1);
  }

  button.addEventListener("pointerdown", (event) => {
    stop();
    held = false;
    if (event.button === 0) timer = setTimeout(repeat, 450, 0);
  });
  ["pointerup", "pointercancel", "pointerleave"].forEach((type) =>
    button.addEventListener(type, stop),
  );
  button.addEventListener("contextmenu", (event) => event.preventDefault());
  button.addEventListener("click", (event) => {
    // Skip the click that ends a hold; keyboard clicks have detail 0
    if (held && event.detail !== 0) return;
    action();
  });
}

function createCard(collection, filmNames) {
  const template = document.querySelector("#collection-template");
  const form = template.content.firstElementChild.cloneNode(true);
  const numberInput = form.querySelector(".start");
  const countInput = form.querySelector(".count");
  const stepButtons = form.querySelectorAll(".step");
  const startButtons = form.querySelectorAll(".start-step");
  const summary = form.querySelector(".summary");
  const total = collection.episodes.length;
  const hasCards = collection.title.startsWith(SHORT_EPISODES);
  const limit = maxCount(collection);
  const labels = getLabels(collection);
  const lastNumber = parseInt(labels.at(-1), 10);

  form.dataset.series = collection.series;
  form.querySelector(".title").textContent = collection.title;
  form.querySelector(".total").textContent = `/ ${lastNumber}`;

  const getCount = () => parseEpisode(countInput.value, limit);

  function describeInvalidStart() {
    const number = parseEpisode(numberInput.value, lastNumber);
    return number ? `Không có tập ${number}` : `Nhập số tập từ 1 đến ${lastNumber}`;
  }

  function refresh() {
    const start = findEpisode(numberInput.value, labels);
    const count = getCount();
    numberInput.setAttribute("aria-invalid", String(start === null));
    countInput.setAttribute("aria-invalid", String(count === null));
    summary.classList.toggle("error", start === null || count === null);
    stepButtons.forEach((button) => {
      button.disabled = count === (button.dataset.step === "1" ? limit : 1);
    });
    startButtons.forEach((button) => {
      button.disabled = start === (button.dataset.step === "1" ? total : 1);
    });
    if (start === null || count === null) {
      summary.textContent =
        start === null ? describeInvalidStart() : `Mỗi lần phát từ 1 đến ${limit} tập`;
      return;
    }
    const episodes = selectEpisodes(collection.episodes, start, count);
    const nameOf = (episode) => filmNames[episode.title]?.vi ?? episode.title;
    const names =
      episodes.length === 1
        ? nameOf(episodes[0])
        : `${nameOf(episodes[0])} → ${nameOf(episodes.at(-1))} (${episodes.length} tập)`;
    summary.textContent = [names, formatDuration(episodes)].filter(Boolean).join(" · ");
  }

  function showProgress({ next, count }) {
    numberInput.value = labels[next - 1];
    countInput.value = count;
    refresh();
  }

  numberInput.addEventListener("focus", () => numberInput.select());
  numberInput.addEventListener("input", refresh);
  // Steps through the list, so missing episodes are skipped and 140a is followed by 140b
  startButtons.forEach((button) =>
    repeatWhileHeld(button, () => {
      const start = findEpisode(numberInput.value, labels);
      const position =
        start === null ? loadProgress(collection).next : start + Number(button.dataset.step);
      numberInput.value = labels[Math.min(total, Math.max(1, position)) - 1];
      refresh();
    }),
  );
  function countChanged() {
    const count = getCount();
    if (count !== null) saveProgress(collection, { ...loadProgress(collection), count });
    refresh();
  }

  countInput.addEventListener("focus", () => countInput.select());
  countInput.addEventListener("input", countChanged);
  stepButtons.forEach((button) =>
    button.addEventListener("click", () => {
      const count = (getCount() ?? 1) + Number(button.dataset.step);
      countInput.value = Math.min(limit, Math.max(1, count));
      countChanged();
    }),
  );

  if (hasCards) {
    form.classList.add("has-cards");
    form.querySelector(".modes").hidden = false;
    const maxInput = form.querySelector(".max-lesson");
    maxInput.addEventListener("focus", () => maxInput.select());
    maxInput.addEventListener("input", () => {
      const lesson = parseEpisode(maxInput.value, LAST_LESSON);
      const valid = lesson >= FIRST_LESSON;
      maxInput.setAttribute("aria-invalid", String(!valid));
      // Not saveMaxLesson: rewriting the field would get in the way of typing
      if (valid) localStorage.setItem("maxLesson", lesson);
    });
    maxInput.addEventListener("change", showMaxLesson);
    form.querySelectorAll(".lesson-step").forEach((button) =>
      button.addEventListener("click", () =>
        saveMaxLesson(loadMaxLesson() + Number(button.dataset.step)),
      ),
    );
    form.querySelectorAll(".mode").forEach((button) =>
      button.addEventListener("click", () => {
        localStorage.setItem("reading", button.dataset.mode);
        showReadingMode();
      }),
    );
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const start = findEpisode(numberInput.value, labels);
    if (busy || !castContext) return;
    const count = getCount();
    if (start === null || count === null) {
      (start === null ? numberInput : countInput).focus();
      return;
    }
    document.activeElement?.blur();
    busy = true;
    refreshButtons();
    try {
      const episodes = selectEpisodes(collection.episodes, start, count);
      const mode = hasCards ? loadReadingMode() : "off";
      const items =
        mode === "off"
          ? episodes
          : withReadingCards(
              episodes,
              cards.filter(({ lesson }) => lesson <= loadMaxLesson()).map(({ url }) => url),
              mode === "start",
            );
      await play(items);
      const progress = { next: nextEpisode(total, start, count), count };
      saveProgress(collection, progress);
      showProgress(loadProgress(collection));
      busy = false;
      showPlayerState();
    } catch (error) {
      console.error("Cast failed", error);
      showMessage(describeError(error));
    } finally {
      busy = false;
      refreshButtons();
    }
  });

  if (collection.episodes.some((episode) => filmNames[episode.title])) {
    const listButton = document.createElement("button");
    listButton.type = "button";
    listButton.className = "open-films";
    listButton.textContent = "Danh sách phim";
    listButton.addEventListener("click", () =>
      openFilmList(collection, filmNames, findEpisode(numberInput.value, labels), (position) => {
        numberInput.value = labels[position - 1];
        refresh();
      }),
    );
    form.querySelector(".title").after(listButton);
  }

  showProgress(loadProgress(collection));
  return form;
}

// YouTube videos cannot be cast from this page, so the button opens the YouTube app instead
function createPlaylistCard(playlist) {
  const card = document.createElement("section");
  card.className = "collection";
  card.dataset.series = playlist.series;
  const title = document.createElement("h2");
  title.className = "title";
  title.textContent = playlist.title;
  const hint = document.createElement("p");
  hint.className = "summary";
  hint.textContent = "Mở YouTube, chọn video rồi bấm biểu tượng cast để chiếu lên TV. Dừng cũng trong YouTube.";
  const link = document.createElement("a");
  link.className = "open";
  link.href = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlist.id)}`;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "Mở YouTube";
  card.append(title, hint, link);
  return card;
}

async function fetchJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function showSeries(series) {
  document.querySelectorAll("#series button").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.textContent === series));
  });
  document.querySelectorAll(".collection").forEach((card) => {
    card.hidden = card.dataset.series !== series;
  });
}

function createSeriesButtons(collections) {
  const names = [...new Set(collections.map((collection) => collection.series))];
  const buttons = names.map((name) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    button.addEventListener("click", () => {
      localStorage.setItem("series", name);
      showSeries(name);
    });
    return button;
  });
  document.querySelector("#series").append(...buttons);
  const saved = localStorage.getItem("series");
  showSeries(names.includes(saved) ? saved : names[0]);
}

function startCast() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("SDK timeout")), SDK_TIMEOUT_MS);
    window.__onGCastApiAvailable = (available) => {
      clearTimeout(timer);
      if (available) resolve();
      else reject(new Error("Cast is not supported"));
    };
    const script = document.createElement("script");
    script.src = SDK_URL;
    script.onerror = () => reject(new Error("SDK failed to load"));
    document.head.append(script);
  });
}

function connectPlayer() {
  castContext = cast.framework.CastContext.getInstance();
  castContext.setOptions({
    receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
    // Reopening the page reconnects, so Stop keeps working
    autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
  });
  player = new cast.framework.RemotePlayer();
  const controller = new cast.framework.RemotePlayerController(player);
  controller.addEventListener(
    cast.framework.RemotePlayerEventType.ANY_CHANGE,
    ({ field }) => field !== "currentTime" && showPlayerState(),
  );
  castContext.addEventListener(
    cast.framework.CastContextEventType.SESSION_STATE_CHANGED,
    showPlayerState,
  );
  showPlayerState();
  // Pictures do not always raise events, so also look regularly
  setInterval(() => {
    const { media } = readTv();
    media?.getStatus(null, () => {}, () => {});
    updateContinueButton();
  }, STATUS_REQUEST_MS);
}

// Sends what comes after the card as a new list, because the TV ignores "next item" on a picture
continueButton.addEventListener("click", async () => {
  const { session, info } = readTv();
  if (!session || busy) return;
  const items = loadSentQueue();
  const shown = items.findIndex((item) => item.card && item.card === info?.contentId);
  // The TV may not say which card it shows, then it is the first one of the list
  const rest = items.slice((shown === -1 ? items.findIndex((item) => item.card) : shown) + 1);
  if (!rest.length) {
    localStorage.removeItem("queue");
    session.endSession(true);
    return;
  }
  busy = true;
  refreshButtons();
  updateContinueButton();
  try {
    await play(rest);
    busy = false;
    showPlayerState();
  } catch (error) {
    console.error("Continue failed", error);
    showMessage(describeError(error));
  } finally {
    busy = false;
    refreshButtons();
  }
});

stopButton.addEventListener("click", async () => {
  try {
    // Choosing the TV joins what it is already playing, which can then be stopped
    if (!castContext.getCurrentSession()) {
      showMessage("Chọn TV để dừng…");
      await castContext.requestSession();
    }
    localStorage.removeItem("queue");
    castContext.getCurrentSession().endSession(true);
  } catch (error) {
    console.error("Stop failed", error);
    showMessage(describeError(error));
  }
});

try {
  const [collections, playlists, filmNames, lessons] = await Promise.all(
    ["collections.json", "playlists.json", "titles.json", "cards.json"].map(fetchJson),
  );
  // The TV downloads the pictures itself, so it needs full addresses
  cards = lessons.map(({ lesson }, index) => ({
    lesson: parseInt(lesson, 10),
    url: new URL(`cards/${String(index + 1).padStart(3, "0")}.png`, location.href).href,
  }));
  document
    .querySelector("#collections")
    .append(
      ...collections.map((collection) => createCard(collection, filmNames)),
      ...playlists.map(createPlaylistCard),
    );
  showMaxLesson();
  showReadingMode();
  createSeriesButtons([...collections, ...playlists]);
  try {
    await startCast();
    connectPlayer();
  } catch (error) {
    console.error(error);
    showMessage("Trình duyệt này không chiếu lên TV được. Hãy mở bằng Chrome trên Android.");
  }
} catch (error) {
  console.error(error);
  showMessage("Không tải được danh sách phim. Kiểm tra mạng rồi mở lại trang.");
}
