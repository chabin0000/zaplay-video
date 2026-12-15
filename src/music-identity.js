// YouTube offers video metadata, not recording IDs. Only recognize a song when
// an artist/track separator is visible; generic titles remain distinct.
const compact = (value) => String(value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const plain = (value) => String(value || "").normalize("NFKC")
  .replace(/^[\s\p{Extended_Pictographic}\uFE0F]+/gu, "")
  .replace(/^\[[^\]]{1,40}\]\s*/u, "")
  .trim();
export function songIdentity(item) {
  const title = plain(item?.title);
  const match = /\s[-–—]\s/.exec(title);
  if (!match) return null;
  const rawArtist = title.slice(0, match.index).split(/\s[:：]\s/).at(-1);
  const before = rawArtist
    .replace(/\([^)]*\)\s*$/u, "").trim();
  const after = title.slice(match.index + match[0].length)
    .split(/\s*[[(|／/]\s*|\s[:：]\s/u)[0]
    .replace(/\s+(?:official|live|cover|lyrics?|lyric|mv|music video|remaster(?:ed)?|radio edit|가사|라이브|커버|노래방).*$/iu, "")
    .trim();
  const artist = compact(before), track = compact(after);
  const artists = [...new Set([artist, ...[...rawArtist.matchAll(/\(([^)]{2,40})\)/gu)].map((entry) => compact(entry[1]))])]
    .filter((entry) => entry.length >= 2);
  return artist.length >= 2 && track.length >= 2
    ? { artist, artists, track, queryArtist: before.slice(0, 40), queryTrack: after.slice(0, 40) } : null;
}

export function sameSong(left, right) {
  const a = songIdentity(left), b = songIdentity(right);
  if (!a) return false;
  if (b && (a.track === b.track || a.track === b.artist || a.artist === b.track)) return true;
  // Covers and lyric uploads may omit the artist/track layout. Limit free-text
  // matching to distinctive track names to avoid blocking generic short words.
  return a.track.length >= 4 && compact(right?.title).includes(a.track);
}
