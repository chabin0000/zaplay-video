const refreshInterval = 60 * 60 * 1000;
const lastPage = 78;

export function createSharedHome({ load, now = Date.now }) {
  let current;
  let previous;

  return async function getPage(page = 0, feedId = "") {
    if (!Number.isInteger(page) || page < 0 || page > lastPage || (page > 0 && !feedId)) return null;
    const time = now();
    if (!feedId && (!current || time - current.time >= refreshInterval)) {
      previous = current;
      current = { id: String(time), time, pages: [], seen: new Set(), pending: null };
    }
    const feed = !feedId || current?.id === feedId ? current : previous?.id === feedId ? previous : null;
    if (!feed) return { expired: true };
    if (page > feed.pages.length) return null;
    if (feed.pages[page]) return feed.pages[page];

    if (!feed.pending) {
      feed.pending = (async () => {
        const { items, failed } = await load({ time: feed.time, page, exclude: feed.seen });
        if (!items.length && failed) throw new Error("Recommendation search unavailable");
        for (const item of items) feed.seen.add(item.videoId);
        const result = { feedId: feed.id, items, nextPage: page < lastPage ? page + 1 : null };
        feed.pages.push(result);
        return result;
      })().finally(() => { feed.pending = null; });
    }
    return feed.pending;
  };
}
