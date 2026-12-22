import assert from "node:assert/strict";
import test from "node:test";
import { createRecommendationProfile, RECOMMENDATION_KEY } from "../src/recommendation-profile.js";
import { createHomeLoader, rankHome } from "../src/recommendations.js";
import { createSharedHome } from "../scripts/shared-home.mjs";

const now = Date.UTC(2026, 11, 12);
const video = (id, title, extra = {}) => ({ videoId: String(id).padStart(11, "0"), title, ...extra });
const piano = video(1, "피아노 연주 기초", { durationSeconds: 150, seconds: 130, watchedAt: now });
const lesson = video(2, "피아노 연주 초급 강좌");
const sports = video(3, "축구 하이라이트", { viewCount: 1e7, discovery: true });

test("공통 추천은 공개 조회수와 최신성으로 정렬하고 이전 페이지의 영상을 제외한다", () => {
  const recent = { ...lesson, publishedAt: new Date(now).toISOString() };
  const items = rankHome([piano, recent, recent, sports], { now });
  assert.deepEqual(items.map((item) => item.videoId), [sports.videoId, lesson.videoId, piano.videoId]);
  assert.equal(items[0].reason, "조회수 높은 영상");
  assert.equal(items[1].reason, "최근 올라온 영상");
  assert.deepEqual(rankHome([lesson, lesson, sports], { now, exclude: [lesson.videoId] })
    .map((item) => item.videoId), [sports.videoId]);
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

test("공통 홈의 동시 방문과 스크롤은 검색 결과를 공유하고 중복 영상을 제거한다", async () => {
  const queries = [];
  let active = 0;
  let time = now;
  const load = createHomeLoader(async (query) => {
    queries.push(query);
    const id = queries.length + 100;
    assert.equal(++active, 1);
    await Promise.resolve();
    active--;
    return { items: [piano, video(id, query, { channelTitle: query })] };
  });
  const getPage = createSharedHome({ load, now: () => time });
  const [first, same] = await Promise.all([getPage(), getPage()]);
  assert.deepEqual(first, same);
  assert.equal(new Set(queries).size, 4);
  assert.equal(queries.length, 4);
  assert.equal(await getPage(2, first.feedId), null);
  const [next, sameNext] = await Promise.all([getPage(1, first.feedId), getPage(1, first.feedId)]);
  assert.deepEqual(next, sameNext);
  assert.equal(queries.length, 6);
  assert.ok(next.items.every((item) => !first.items.some(({ videoId }) => videoId === item.videoId)));
  time += 60 * 60 * 1000;
  assert.notEqual((await getPage()).feedId, first.feedId);
  assert.deepEqual(await getPage(1, first.feedId), next);
  time += 60 * 60 * 1000;
  await getPage();
  assert.deepEqual(await getPage(1, first.feedId), { expired: true });
});

test("공통 추천을 만드는 데 실패하면 다음 요청에서 다시 시도한다", async () => {
  let attempts = 0;
  const getPage = createSharedHome({ now: () => now, load: async () => {
    attempts++;
    return { items: attempts === 1 ? [] : [piano], failed: attempts === 1 };
  } });
  await assert.rejects(getPage());
  assert.deepEqual((await getPage()).items, [piano]);
});
