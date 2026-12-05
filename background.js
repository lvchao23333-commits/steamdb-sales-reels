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
  const defaultSubId =
    raw.package_groups?.[0]?.subs?.[0]?.packageid ||
    (Array.isArray(raw.packages) && raw.packages.length > 0 ? raw.packages[0] : null);

  return {
    appId: String(appId),
    defaultSubId: defaultSubId ? Number(defaultSubId) : null,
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

async function getSteamWebApiToken() {
  const loginCookie = await chrome.cookies.get({
    url: "https://store.steampowered.com",
    name: "steamLoginSecure"
  });
  if (!loginCookie || !loginCookie.value) {
    return {
      ok: false,
      needLogin: true,
      error: "未检测到 Steam 登录状态，请先在 Chrome 登录 store.steampowered.com"
    };
  }

  // Primary: fetch store homepage with credentials and extract loyalty_webapi_token / webapi_token
  try {
    const htmlRes = await fetch("https://store.steampowered.com/", {
      credentials: "include"
    });
    if (htmlRes.ok) {
      const html = await htmlRes.text();
      const patterns = [
        /data-loyalty_webapi_token="(?:&quot;)?([^"&]+)(?:&quot;)?"/,
        /"loyalty_webapi_token"\s*:\s*"([^"]+)"/,
        /&quot;loyalty_webapi_token&quot;:&quot;([^&]+)&quot;/,
        /"webapi_token"\s*:\s*"([^"]+)"/,
        /&quot;webapi_token&quot;:&quot;([^&]+)&quot;/
      ];
      for (const re of patterns) {
        const m = html.match(re);
        if (m?.[1] && m[1].length > 20) {
          return { ok: true, accessToken: m[1] };
        }
      }
    }
  } catch (_) {}

  // Fallback: steamLoginSecure cookie format is "<steamid>||<jwt_access_token>"
  try {
    const decoded = decodeURIComponent(loginCookie.value);
    const parts = decoded.split("||");
    if (parts.length >= 2 && parts[1].startsWith("ey")) {
      return { ok: true, accessToken: parts[1] };
    }
  } catch (_) {}

  return {
    ok: false,
    needLogin: true,
    error: "无法获取 Steam 购物车令牌，请先打开 store.steampowered.com 确认已登录"
  };
}

async function addToSteamCart(appId, subId, cc = "cn") {
  try {
    const auth = await getSteamWebApiToken();
    if (!auth.ok) return auth;

    let targetSubId = subId;
    if (!targetSubId) {
      const details = await fetchAppDetails(appId, cc, "schinese");
      targetSubId = details?.data?.defaultSubId || null;
    }

    if (!targetSubId) {
      return {
        ok: false,
        error: "未找到该游戏的购买包 ID（可能是免费或锁区商品），请前往商店页查看"
      };
    }

    const payload = {
      user_country: (cc || "CN").toUpperCase(),
      items: [{ packageid: Number(targetSubId) }],
      navdata: {
        domain: "store.steampowered.com",
        controller: "default",
        method: "default",
        is_client: false
      }
    };

    const res = await fetch(
      `https://api.steampowered.com/IAccountCartService/AddItemsToCart/v1/?access_token=${encodeURIComponent(
        auth.accessToken
      )}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
        },
        body: `input_json=${encodeURIComponent(JSON.stringify(payload))}`
      }
    );

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        needLogin: true,
        error: "Steam 登录状态已过期或未登录，请先登录 store.steampowered.com"
      };
    }

    if (!res.ok) {
      return { ok: false, error: `加入购物车失败 (HTTP ${res.status})` };
    }

    const data = await res.json().catch(() => null);
    if (data?.response?.cart) {
      return { ok: true, subId: targetSubId };
    }
    return { ok: true, subId: targetSubId };
  } catch (err) {
    return { ok: false, error: err?.message || "加入购物车请求失败" };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "FETCH_APP_DETAILS") {
    fetchAppDetails(message.appId, message.cc || "cn", message.lang || "schinese").then(
      sendResponse
    );
    return true; // keep message channel open for async response
  }
  if (message?.type === "ADD_TO_CART") {
    addToSteamCart(message.appId, message.subId, message.cc || "cn").then(sendResponse);
    return true;
  }
});
