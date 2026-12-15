import assert from "node:assert/strict";
import test from "node:test";
import { createRecommendationProfile, RECOMMENDATION_KEY } from "../src/recommendation-profile.js";
import { createHomeLoader, rankHome } from "../src/recommendations.js";

const now = Date.UTC(2026, 11, 12);
const video = (id, title, extra = {}) => ({ videoId: String(id).padStart(11, "0"), title, ...extra });
const piano = video(1, "피아노 연주 기초", { durationSeconds: 150, seconds: 130, watchedAt: now });
const lesson = video(2, "피아노 연주 초급 강좌");
const sports = video(3, "축구 하이라이트", { viewCount: 1e7, discovery: true });

test("홈은 인기보다 최근 시청을 우선하고 시청 완료 및 관심 없음 영상을 낮춘다", () => {
  const items = rankHome([sports, lesson, piano], { history: [piano] }, { now });
  assert.deepEqual(items.map((item) => item.videoId), [lesson.videoId, sports.videoId, piano.videoId]);
  assert.equal(items[0].reason, "시청 기록 기반");
  assert.deepEqual(rankHome([lesson, lesson, sports], { dismissed: [lesson.videoId] }, { now })
    .map((item) => item.videoId), [sports.videoId]);

  const fromSearch = rankHome([sports, lesson], {
    searches: [{ query: "피아노 연주", count: 2, searchedAt: now }],
  }, { now });
  assert.equal(fromSearch[0].reason, "최근 검색 기반");
  const fromSaved = rankHome([sports, lesson], { saved: [piano, piano] }, { now });
  assert.equal(fromSaved[0].reason, "저장한 영상과 비슷함");
});

test("기존 프로필을 읽고 검색·관심 없음 기록을 새로 저장한다", () => {
  const values = new Map([[RECOMMENDATION_KEY, JSON.stringify({ version: 1, history: [piano] })]]);
  const storage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) };
  const profile = createRecommendationProfile({ storage, now: () => now });
  profile.search("피아노  연주");
  profile.search("피아노 연주");
  profile.dismiss(lesson);
  const reloaded = createRecommendationProfile({ storage }).snapshot();
  assert.equal(reloaded.history[0].seconds, 130);
  assert.deepEqual(reloaded.searches, [{ query: "피아노 연주", count: 2, searchedAt: now }]);
  assert.deepEqual(reloaded.dismissed, [lesson.videoId]);
  assert.equal(reloaded.hiddenVideos[0].title, lesson.title);
});

test("홈은 새 사용자를 위해 여러 주제를 가져오고 검색 서버 동시 요청 제한과 캐시를 지킨다", async () => {
  const queries = [];
  let active = 0;
  const load = createHomeLoader({ now: () => now, search: async (query) => {
    queries.push(query);
    const id = queries.length;
    assert.ok(++active <= 2);
    await Promise.resolve();
    active--;
    if (id === 1) throw new Error("일시적인 검색 오류");
    return { items: [video(id, query, { channelTitle: query })] };
  } });
  const initial = await load({});
  assert.equal(initial.personalized, false);
  assert.equal(initial.failed, true);
  assert.equal(initial.items.length, 3);
  await load({});
  assert.equal(queries.length, 5);
  const personalized = await load({ searches: [{ query: "피아노 연주", count: 1, searchedAt: now }] });
  assert.ok(queries.includes("피아노 연주"));
  assert.equal(personalized.personalized, true);
});
