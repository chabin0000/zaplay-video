import { searchVideos } from "./api.js";
import { normalizeVideo } from "./library-store.js";
import { sameSong, songIdentity } from "./music-identity.js";

const noise = new Set(["official", "video", "music", "the", "and", "with", "youtube", "shorts", "동영상", "영상", "가사", "lyrics", "모음", "full", "ver", "hd", "live"]);
const topics = [
  { id: "music", pattern: /피아노|연주|음악|노래|뮤직|가수|콘서트|커버|기타|재즈|힙합|랩|플레이리스트|밴드|가사|라이브|노래방|piano|song|music|cover|concert|jazz|guitar|kpop|mnet|smtm|lyrics/i, queries: ["라이브 밴드 공연", "재즈 연주", "어쿠스틱 커버", "새로운 한국 음악"], adjacent: ["entertainment", "travel"] },
  { id: "gaming", pattern: /게임|마인크래프트|로블록스|롤 |리그오브|발로란트|배그|game|gaming|minecraft|roblox|valorant/i, queries: ["신작 게임 플레이", "게임 챌린지", "인디 게임 추천", "게임 명장면"], adjacent: ["tech", "entertainment"] },
  { id: "food", pattern: /요리|음식|먹방|레시피|맛집|베이킹|food|cook|recipe|baking/i, queries: ["세계 길거리 음식", "간단한 요리 레시피", "맛집 여행", "디저트 만들기"], adjacent: ["travel", "entertainment"] },
  { id: "tech", pattern: /과학|우주|기술|컴퓨터|개발|코딩|인공지능|로봇|스마트폰|science|space|tech|coding|robot|ai\b/i, queries: ["신기한 과학 실험", "우주 다큐멘터리", "새로운 기술 이야기", "컴퓨터 만들기"], adjacent: ["learning", "gaming"] },
  { id: "travel", pattern: /여행|브이로그|풍경|캠핑|일상|travel|vlog|camping/i, queries: ["세계 여행 브이로그", "국내 숨은 여행지", "캠핑 자연 풍경", "일상 브이로그"], adjacent: ["food", "music"] },
  { id: "sports", pattern: /축구|야구|농구|스포츠|운동|헬스|fitness|sport|football|soccer|basketball/i, queries: ["스포츠 명장면", "새로운 운동 도전", "축구 하이라이트", "홈트레이닝"], adjacent: ["travel", "entertainment"] },
  { id: "learning", pattern: /역사|공부|교육|영어|수학|다큐|지식|history|learn|documentary/i, queries: ["흥미로운 역사 이야기", "세상 지식 다큐", "영어 일상 회화", "새로운 취미 배우기"], adjacent: ["tech", "travel"] },
  { id: "entertainment", pattern: /예능|웃긴|코미디|영화|리뷰|인터뷰|챌린지|comedy|funny|movie|interview/i, queries: ["재미있는 인터뷰", "예능 명장면", "영화 이야기", "새로운 취미 도전"], adjacent: ["music", "food"] },
];
export function topicWords(title = "") {
  return [...new Set(title.toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)/g, " ").match(/[\p{L}\p{N}]{2,}/gu) || [])]
    .filter((word) => !noise.has(word) && !/^\d+$/.test(word)).slice(0, 8);
}
export function relatedQuery(item) {
  return (topicWords(item.title).slice(0, 2).join(" ") || item.channelTitle || item.title || "동영상").slice(0, 100);
}
const topic = (item) => topics.find((entry) => entry.pattern.test((item.title || "") + " " + (item.channelTitle || "")));
const similarity = (a, b) => {
  const left = topicWords(a.title), right = new Set(topicWords(b.title));
  const overlap = left.filter((word) => right.has(word)).length;
  return overlap / Math.max(1, Math.min(left.length, right.size));
};
const interests = (profile) => [
  ...(profile.saved || []).map((item) => ({ item, weight: 1.5 })),
  ...(profile.history || []).filter((item) => item.seconds >= 10).map((item, index) => ({ item, weight: Math.min(2, item.seconds / 60) / (1 + index * .15) })),
].slice(0, 60);

const day = 24 * 60 * 60 * 1000;
const ageInDays = (timestamp, now) => Number.isFinite(timestamp) ? Math.max(0, now - timestamp) / day : Infinity;
const decay = (timestamp, now, halfLife) => 2 ** (-ageInDays(timestamp, now) / halfLife);
const channelKey = (item) => (item.channelTitle || "").trim().toLowerCase();
export function rankHome(candidates, { limit = 36, now = Date.now(), exclude = [] } = {}) {
  const seen = new Set(exclude);
  let ranked = candidates.flatMap((raw) => {
    const item = normalizeVideo(raw);
    if (!item || seen.has(item.videoId)) return [];
    seen.add(item.videoId);
    const popularity = Math.min(1.4, Math.log10(1 + (item.viewCount || 0)) * .18);
    const freshness = item.liveStatus === "live" ? 1 : decay(Date.parse(item.publishedAt), now, 45);
    const reason = item.liveStatus === "live" ? "" : freshness > .7 ? "최근 올라온 영상" : popularity > 1 ? "조회수 높은 영상" : "";
    return [{ item: { ...item, reason }, channel: channelKey(item), score: popularity + freshness * .7, overlap: 0 }];
  });

  const picks = [], channels = new Map();
  const adjusted = ({ channel, score, overlap }) => score - (channels.get(channel) || 0) * 1.8 - overlap * 1.4;
  while (ranked.length && picks.length < limit) {
    const best = ranked.reduce((best, candidate) => adjusted(candidate) > adjusted(best) ? candidate : best);
    picks.push(best.item);
    if (best.channel) channels.set(best.channel, (channels.get(best.channel) || 0) + 1);
    ranked = ranked.filter((candidate) => candidate !== best && !sameSong(best.item, candidate.item));
    for (const candidate of ranked) candidate.overlap = Math.max(candidate.overlap, similarity(best.item, candidate.item));
  }
  return picks;
}

const homeQueries = topics[0].queries.flatMap((_, index) => topics.map((entry) => entry.queries[index]));

export function createHomeLoader(search) {
  return async ({ time, page, exclude }) => {
    const rotation = Math.floor(time / (60 * 60 * 1000));
    const firstSlot = page ? 4 + (page - 1) * 2 : 0;
    const count = page ? 2 : 4;
    const pool = [];
    let failed = false;
    for (let slot = firstSlot; slot < firstSlot + count; slot++) {
      const query = homeQueries[(rotation + slot) % homeQueries.length];
      const start = Math.floor(slot / homeQueries.length) * 20;
      try {
        const { items } = await search(query, start);
        pool.push(...items);
      } catch {
        failed = true;
      }
    }
    return { items: rankHome(pool, { now: time, exclude, limit: page ? 36 : 48 }), failed };
  };
}

/** Relevance + local interests, followed by diversity-aware selection. */
export function rankRelated(current, candidates, limit = 8, profile = {}) {
  const ids = new Set([current.videoId, ...(profile.dismissed || [])]);
  const watched = new Set((profile.history || []).map((item) => item.videoId));
  const exposed = new Set(profile.exposed || []);
  const currentTopic = topic(current)?.id;
  const radioTrack = songIdentity(current) && current.durationSeconds >= 60 && current.durationSeconds <= 900;
  const preferences = interests(profile);
  const ranked = candidates.flatMap((raw, index) => {
    const item = normalizeVideo(raw);
    if (!item || ids.has(item.videoId) || sameSong(current, item) ||
      (radioTrack && item.durationSeconds !== null && (item.durationSeconds < 60 || item.durationSeconds > 1200)) ||
      (profile.recent || []).some((previous) => sameSong(previous, item))) return [];
    ids.add(item.videoId);
    const overlap = similarity(current, item);
    const sameChannel = Boolean(current.channelTitle && current.channelTitle === item.channelTitle);
    const affinity = preferences.reduce((best, { item: seed, weight }) => Math.max(best,
      (similarity(seed, item) * 3 + (topic(seed)?.id && topic(seed)?.id === topic(item)?.id ? 2 : 0) + (seed.channelTitle && seed.channelTitle === item.channelTitle ? 1 : 0)) * weight), 0);
    const sameTopic = currentTopic && currentTopic === topic(item)?.id;
    const relevantLive = item.liveStatus === "live" && (sameTopic || sameChannel || overlap > 0 || affinity > 1);
    const musicTrack = songIdentity(current);
    const source = raw.source || "context";
    const recent = profile.recent || [];
    const channelRepeats = recent.filter((entry) => item.channelTitle && entry.channelTitle === item.channelTitle).length;
    const recentSimilarity = Math.max(0, ...recent.map((entry) => similarity(entry, item)));
    const reason = affinity > 1 ? "시청·저장 관심사" : sameChannel ? "좋아할 만한 채널 영상" : overlap > 0 ? "비슷한 주제" : sameTopic ? "같은 분야의 다른 영상" : "새로운 발견";
    const score = overlap * 6 + (sameTopic ? 2 : 0) + (sameChannel ? 1 : 0) + Math.min(affinity, 5)
      + (musicTrack && songIdentity(item) ? 4 : 0)
      + (relevantLive ? 2 : 0)
      + (source === "discovery" ? 1 : 0) - (watched.has(item.videoId) ? 7 : 0) - (exposed.has(item.videoId) ? 1.5 : 0)
      - Math.min(6, channelRepeats * 2) - recentSimilarity * 1.5;
    return [{ ...item, reason, score, source, affinity, index, relevantLive }];
  });
  const result = [], channels = new Map(), artistCounts = new Map();
  const artistParents = new Map();
  const findArtist = (artist) => {
    if (!artistParents.has(artist)) artistParents.set(artist, artist);
    const parent = artistParents.get(artist);
    if (parent !== artist) artistParents.set(artist, findArtist(parent));
    return artistParents.get(artist);
  };
  for (const item of [current, ...ranked]) {
    const aliases = songIdentity(item)?.artists || [];
    for (const alias of aliases.slice(1)) artistParents.set(findArtist(alias), findArtist(aliases[0]));
  }
  const artistOf = (item) => { const artist = songIdentity(item)?.artist; return artist ? findArtist(artist) : null; };
  const choose = (pool) => {
    const eligible = pool.filter((item) => !result.includes(item) && !result.some((picked) => sameSong(picked, item)) &&
      (!item.channelTitle || (channels.get(item.channelTitle) || 0) < 2) &&
      (!artistOf(item) || (artistCounts.get(artistOf(item)) || 0) < 2));
    const adjusted = (item) => item.score - Math.max(0, ...result.map((picked) => similarity(picked, item))) * 4
      - (channels.get(item.channelTitle) || 0) * 3;
    eligible.sort((a, b) => adjusted(b) - adjusted(a) || a.index - b.index);
    const item = eligible[0];
    if (item) {
      result.push(item);
      channels.set(item.channelTitle, (channels.get(item.channelTitle) || 0) + 1);
      const artist = artistOf(item);
      if (artist) artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
    }
    return item;
  };
  const musicCandidates = songIdentity(current) ? ranked.filter((item) => songIdentity(item)) : [];
  choose(musicCandidates.length ? musicCandidates : ranked);
  if (limit >= 4) {
    choose(ranked.filter((item) => item.affinity > 1 && !watched.has(item.videoId)));
    choose(ranked.filter((item) => item.source === "discovery" && !watched.has(item.videoId)));
    if (!result.some((item) => item.liveStatus === "live")) choose(ranked.filter((item) => item.relevantLive && !watched.has(item.videoId)));
  }
  while (result.length < limit && choose(ranked)) {}
  // Sparse results can fill the tail; a rich feed keeps the channel cap.
  if (result.length < Math.min(4, limit)) {
    for (const item of ranked.sort((a, b) => b.score - a.score || a.index - b.index)) {
      if (!result.includes(item) && !result.some((picked) => sameSong(picked, item)) &&
        (!artistOf(item) || (artistCounts.get(artistOf(item)) || 0) < 2)) {
        result.push(item);
        const artist = artistOf(item);
        if (artist) artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
      }
      if (result.length >= limit) break;
    }
  }
  return result.slice(0, limit).map(({ score, source, affinity, index, relevantLive, ...item }) => item);
}

export function createRelatedLoader({ search = searchVideos, getProfile = () => ({}), random = Math.random, now = Date.now } = {}) {
  const cache = new Map();
  const seed = Math.floor(random() * 1000);
  return async (current, candidates = [], signal, { visited = [], recent = [] } = {}) => {
    signal?.throwIfAborted();
    const profile = { ...getProfile(), recent };
    const category = topic(current);
    const track = songIdentity(current);
    const radioTrack = track && current.durationSeconds >= 60 && current.durationSeconds <= 900;
    // Rotate on video changes while keeping repeated loads of one video stable.
    const rotation = [...current.videoId].reduce((sum, char) => sum + char.charCodeAt(0), seed);
    const pick = (values) => values[rotation % values.length];
    const broad = category ? pick(category.queries) : topicWords(current.title).slice(-2).join(" ") || current.channelTitle;
    const seeds = interests(profile).filter(({ item }) => item.videoId !== current.videoId && !sameSong(current, item))
      .sort((a, b) => b.weight - a.weight);
    const interest = seeds.length ? relatedQuery(seeds[rotation % Math.min(3, seeds.length)].item) : category?.queries[(rotation + 1) % category.queries.length] || "흥미로운 지식 이야기";
    const adjacent = category ? topics.find((entry) => entry.id === pick(category.adjacent)) : topics[rotation % topics.length];
    const discovery = category?.id === "music"
      ? pick(["한국 인디 밴드 신곡", "재즈 라이브 공연", "시티팝 음악", "록 밴드 공연"])
      : pick(adjacent.queries);
    const requests = [
      { query: track ? `${track.queryArtist} 노래 -${track.queryTrack.split(/\s+/u)[0]}`.slice(0, 100) : relatedQuery(current), source: "context" },
      { query: broad, source: "topic" },
      { query: interest, source: "interest" },
      { query: discovery, source: "discovery" },
    ].filter((entry, index, list) => entry.query && list.findIndex((other) => other.query === entry.query) === index);
    const pages = await Promise.allSettled(requests.map(async ({ query, source }) => {
      let page = cache.get(query);
      if (!page || now() - page.time > 10 * 60 * 1000) {
        const data = await search(query, signal);
        signal?.throwIfAborted();
        page = { items: data.items, nextPageToken: data.nextPageToken, time: now() };
        cache.set(query, page);
        if (cache.size > 40) cache.delete(cache.keys().next().value);
      }
      return page.items.map((item) => ({ ...item, source }));
    }));
    signal?.throwIfAborted();
    const pool = pages.flatMap((page) => page.status === "fulfilled" ? page.value : []);
    const seen = new Set([current.videoId, ...visited, ...(profile.dismissed || [])]);
    const eligible = (item) => !seen.has(item.videoId) && !sameSong(current, item) &&
      !(radioTrack && Number.isFinite(item.durationSeconds) && (item.durationSeconds < 60 || item.durationSeconds > 1200)) &&
      !recent.some((previous) => sameSong(previous, item));
    const unseenCount = () => new Set([...pool, ...candidates].filter(eligible).map((item) => songIdentity(item)?.track || item.videoId)).size;
    if (unseenCount() < 4) {
      const entry = requests.find(({ query }) => cache.get(query)?.nextPageToken);
      if (entry) {
        try {
          const cached = cache.get(entry.query);
          const next = await search(entry.query, signal, cached.nextPageToken);
          signal?.throwIfAborted();
          cached.items = [...cached.items, ...next.items].slice(-100);
          cached.nextPageToken = next.nextPageToken;
          pool.push(...next.items.map((item) => ({ ...item, source: entry.source })));
        } catch (error) { if (error.name === "AbortError") throw error; }
      }
    }
    if (!pool.length && !candidates.length && pages.every((page) => page.status === "rejected")) throw pages[0].reason;
    signal?.throwIfAborted();
    const all = [...pool, ...candidates];
    const fresh = all.filter((item) => !seen.has(item.videoId));
    return rankRelated(current, fresh.length ? fresh : all, 8, profile);
  };
}
