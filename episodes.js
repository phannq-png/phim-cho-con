// Pure episode logic, kept free of browser APIs so it can be tested with Node.

export function parseEpisode(text, total) {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const number = Number(trimmed);
  return number >= 1 && number <= total ? number : null;
}

export function selectEpisodes(episodes, start, count) {
  return episodes.slice(start - 1, start - 1 + count);
}

// Puts a reading card after every episode, and with `startWithCard` also before the first one,
// taking the lessons in order from position `start`. The TV stays on a card until an adult moves on.
export function withReadingCards(episodes, cards, start, startWithCard = false) {
  let used = 0;
  const nextCard = (lastCard) => ({ card: cards[(start - 1 + used++) % cards.length], lastCard });
  const items = startWithCard ? [nextCard(false)] : [];
  episodes.forEach((episode, index) => {
    items.push(episode, nextCard(index === episodes.length - 1));
  });
  return items;
}

export function nextLesson(total, start, count) {
  return ((start - 1 + count) % total) + 1;
}

export function nextEpisode(total, start, count) {
  const next = start + count;
  return next > total ? 1 : next;
}

export function formatDuration(episodes) {
  if (episodes.some((episode) => !episode.duration_seconds)) return "";
  const seconds = episodes.reduce((sum, episode) => sum + episode.duration_seconds, 0);
  const minutes = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(minutes / 60);
  const parts = [];
  if (hours) parts.push(`${hours} giờ`);
  if (minutes % 60) parts.push(`${minutes % 60} phút`);
  return `khoảng ${parts.join(" ")}`;
}

// Labels are what people see and type. Collections with numbering "title" use the episode
// number in the title ("Anpanman - 0140a" -> "140a"), others use the position in the list.
export function getLabels(collection) {
  return collection.episodes.map((episode, index) => {
    const match = collection.numbering === "title" && episode.title.match(/(\d+)([a-z]?)$/);
    return match ? `${Number(match[1])}${match[2]}` : String(index + 1);
  });
}

// Returns the position (from 1) of the typed label. "140" finds the first part of episode 140.
export function findEpisode(text, labels) {
  const match = text.trim().toLowerCase().match(/^0*(\d+)([a-z]?)$/);
  if (!match) return null;
  const [, number, part] = match;
  const index = labels.findIndex((label) =>
    part ? label === number + part : parseInt(label, 10) === Number(number),
  );
  return index === -1 ? null : index + 1;
}
