import {
  findEpisode,
  formatDuration,
  getLabels,
  nextEpisode,
  parseEpisode,
  selectEpisodes,
} from "./episodes.js";

const SDK_URL = "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";
const SDK_TIMEOUT_MS = 15000;
// Chromecast downloads the whole MP4 index (several MB) before playback starts
const LOAD_TIMEOUT_MS = 60000;
const POLL_MS = 250;
const MAX_COUNT = 20;
const STATUS_REQUEST_MS = 2000;

const messageElement = document.querySelector("#message");
const stopButton = document.querySelector("#stop");

let castContext = null;
let player = null;
let busy = false;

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

// --- Casting ---

function buildQueue(episodes) {
  return episodes.map((episode) => {
    const media = new chrome.cast.media.MediaInfo(episode.url, "video/mp4");
    media.streamType = chrome.cast.media.StreamType.BUFFERED;
    media.metadata = new chrome.cast.media.GenericMediaMetadata();
    media.metadata.title = episode.title;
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

async function play(episodes) {
  if (!castContext.getCurrentSession()) {
    showMessage("Chọn TV để phát…");
    await castContext.requestSession();
  }
  showMessage(`Đang tải ${episodes[0].title}… có thể mất tới 1 phút`);
  const session = castContext.getCurrentSession();
  await waitUntilPlaying(session, await loadQueue(session, episodes));
}

function showPlayerState() {
  refreshButtons();
  if (busy) return;
  const title = player.mediaInfo?.metadata?.title;
  if (!player.isConnected) {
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
      await play(selectEpisodes(collection.episodes, start, count));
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
}

stopButton.addEventListener("click", async () => {
  try {
    // Choosing the TV joins what it is already playing, which can then be stopped
    if (!castContext.getCurrentSession()) {
      showMessage("Chọn TV để dừng…");
      await castContext.requestSession();
    }
    castContext.getCurrentSession().endSession(true);
  } catch (error) {
    console.error("Stop failed", error);
    showMessage(describeError(error));
  }
});

try {
  const [collections, playlists, filmNames] = await Promise.all(
    ["collections.json", "playlists.json", "titles.json"].map(fetchJson),
  );
  document
    .querySelector("#collections")
    .append(
      ...collections.map((collection) => createCard(collection, filmNames)),
      ...playlists.map(createPlaylistCard),
    );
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
