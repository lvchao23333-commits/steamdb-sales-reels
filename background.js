// Background service worker: fetches & caches Steam Store appdetails (trailers, screenshots, descriptions, prices)

const CACHE_LIMIT = 300;
const detailsCache = new Map();
const inflightRequests = new Map();

function toHttps(url) {
  if (!url || typeof url !== "string") return "";
  return url.replace(/^http:\/\//i, "https://");
}

function setCache(key, value) {
  if (detailsCache.has(key)) {
    detailsCache.delete(key);
  }
  detailsCache.set(key, value);
  if (detailsCache.size > CACHE_LIMIT) {
    const oldestKey = detailsCache.keys().next().value;
    detailsCache.delete(oldestKey);
  }
}

function normalizeAppData(appId, raw) {
  const movies = Array.isArray(raw.movies)
    ? raw.movies
        .map((m) => {
          const mp4 = m.mp4 || {};
          const webm = m.webm || {};
          const videoUrl = toHttps(
            mp4["480"] || mp4.max || webm["480"] || webm.max || m.hls_h264 || ""
          );
          const hdUrl = toHttps(
            mp4.max || webm.max || mp4["480"] || webm["480"] || m.hls_h264 || ""
          );
          return {
            id: m.id,
            name: m.name || "宣传片",
            thumbnail: toHttps(m.thumbnail || ""),
            videoUrl,
            hdUrl
          };
        })
        .filter((m) => Boolean(m.videoUrl))
    : [];

  const screenshots = Array.isArray(raw.screenshots)
    ? raw.screenshots.slice(0, 8).map((s) => ({
        thumbnail: toHttps(s.path_thumbnail || ""),
        full: toHttps(s.path_full || s.path_thumbnail || "")
      }))
    : [];

  const genres = Array.isArray(raw.genres)
    ? raw.genres.map((g) => g.description).filter(Boolean)
    : [];

  const price = raw.price_overview || null;

  return {
    appId: String(appId),
    name: raw.name || "",
    shortDescription: raw.short_description || "",
    headerImage: toHttps(raw.header_image || ""),
    releaseDate: raw.release_date?.date || "",
    genres,
    priceOverview: price
      ? {
          currency: price.currency || "CNY",
          initialFormatted: price.initial_formatted || "",
          finalFormatted: price.final_formatted || "",
          discountPercent: Number(price.discount_percent || 0)
        }
      : null,
    movies,
    screenshots
  };
}

async function fetchAppDetails(appId, cc = "cn", lang = "schinese") {
  const cacheKey = `${appId}:${cc}:${lang}`;
  if (detailsCache.has(cacheKey)) {
    return { ok: true, data: detailsCache.get(cacheKey), cached: true };
  }

  if (inflightRequests.has(cacheKey)) {
    return inflightRequests.get(cacheKey);
  }

  const promise = (async () => {
    try {
      const url = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(
        appId
      )}&cc=${encodeURIComponent(cc)}&l=${encodeURIComponent(lang)}`;

      const res = await fetch(url, { credentials: "omit" });
      if (res.status === 429) {
        return { ok: false, error: "Steam 接口请求过于频繁 (429)，请稍等片刻再试" };
      }
      if (!res.ok) {
        return { ok: false, error: `Steam 接口返回 HTTP ${res.status}` };
      }

      const json = await res.json();
      const entry = json?.[String(appId)];
      if (!entry || !entry.success || !entry.data) {
        return { ok: false, error: "该游戏在当前区服暂无详情数据（可能锁区或已下架）" };
      }

      const normalized = normalizeAppData(appId, entry.data);
      setCache(cacheKey, normalized);
      return { ok: true, data: normalized, cached: false };
    } catch (err) {
      return { ok: false, error: err?.message || "网络请求失败" };
    } finally {
      inflightRequests.delete(cacheKey);
    }
  })();

  inflightRequests.set(cacheKey, promise);
  return promise;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "FETCH_APP_DETAILS") {
    fetchAppDetails(message.appId, message.cc || "cn", message.lang || "schinese").then(
      sendResponse
    );
    return true; // keep message channel open for async response
  }
});
