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
