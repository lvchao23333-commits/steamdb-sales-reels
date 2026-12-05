(() => {
  if (window.__sdbReelsInitialized) return;
  window.__sdbReelsInitialized = true;

  const STORAGE_KEYS = {
    SEEN: "sdb_reels_seen_apps",
    BOOKMARKS: "sdb_reels_bookmarks",
    ANCHORS: "sdb_reels_anchors",
    SETTINGS: "sdb_reels_settings"
  };

  const DEFAULT_SETTINGS = {
    onlyUnseen: true,
    autoPlay: true,
    muted: false
  };

  let state = {
    seenApps: {},
    bookmarks: {},
    anchors: {},
    settings: { ...DEFAULT_SETTINGS },
    allRows: [],
    queue: [],
    currentIndex: 0,
    mediaIndex: 0,
    mediaItems: [],
    currentDetails: null,
    isOpen: false,
    drawerOpen: false,
    wheelLockUntil: 0,
    seenTimer: null,
    preloadTimer: null,
    playerReady: false,
    pendingPlayerMsg: null,
    detailsCache: new Map(),
    preloadedImages: new Set(),
    cartAdded: new Set(),
    isPaging: false
  };

  const els = {};

  function getCc() {
    return new URLSearchParams(location.search).get("cc") || "cn";
  }

  function getFilterKey() {
    return location.search || "default";
  }

  async function loadStorage() {
    const data = await chrome.storage.local.get(Object.values(STORAGE_KEYS));
    state.seenApps = data[STORAGE_KEYS.SEEN] || {};
    state.bookmarks = data[STORAGE_KEYS.BOOKMARKS] || {};
    state.anchors = data[STORAGE_KEYS.ANCHORS] || {};
    state.settings = { ...DEFAULT_SETTINGS, ...(data[STORAGE_KEYS.SETTINGS] || {}) };
  }

  async function saveKey(key, value) {
    await chrome.storage.local.set({ [key]: value });
  }

  function parsePriceNumber(text) {
    if (!text) return null;
    const cleaned = text.replace(/,/g, "").match(/\d+(\.\d+)?/);
    return cleaned ? parseFloat(cleaned[0]) : null;
  }

  function parseSteamDbSalesRows() {
    const rowNodes = Array.from(
      document.querySelectorAll("table.table-sales tbody tr[data-appid], tr.app[data-appid]")
    );
    const seenIds = new Set();
    const rows = [];

    for (const tr of rowNodes) {
      if (tr.offsetParent === null) continue; // skip hidden rows
      const appId = tr.getAttribute("data-appid")?.trim();
      if (!appId || seenIds.has(appId)) continue;
      seenIds.add(appId);

      const titleEl =
        tr.querySelector("a.b") ||
        tr.querySelector("td:nth-child(3) a") ||
        tr.querySelector(`a[href*="/app/${appId}"]`);
      const title = titleEl?.textContent?.trim() || `App ${appId}`;

      const cells = Array.from(tr.querySelectorAll("td"));
      let discount = 0;
      let discountText = "";
      let priceText = "";
      let ratingText = "";
      let isHistoricalLow = false;

      for (const td of cells) {
        const txt = td.textContent?.trim() || "";
        if (!discountText && /^-\d+%$/.test(txt)) {
          discountText = txt;
          discount = parseInt(txt.replace(/[^0-9]/g, ""), 10) || 0;
          if (
            td.classList.contains("highest-discount") ||
            td.querySelector(".highest-discount") ||
            /lowest/i.test(td.title || "")
          ) {
            isHistoricalLow = true;
          }
          continue;
        }
        if (td.classList.contains("price-discount")) {
          isHistoricalLow = true;
        }
        if (!priceText && /[¥$€£₩₽₹]/.test(txt)) {
          priceText = txt.replace(/\s+/g, " ");
          continue;
        }
        if (!ratingText && /^\d+(\.\d+)?%$/.test(txt)) {
          ratingText = txt;
        }
      }

      if (!isHistoricalLow) {
        const lowMarker = tr.querySelector(".highest-discount, [data-tooltip*='lowest' i]");
        if (lowMarker) isHistoricalLow = true;
      }

      const img = tr.querySelector("img");
      const thumbUrl =
        img?.getAttribute("src") ||
        `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`;

      rows.push({
        appId,
        title,
        discount,
        discountText: discountText || (discount ? `-${discount}%` : ""),
        priceText,
        priceNum: parsePriceNumber(priceText),
        ratingText,
        isHistoricalLow,
        thumbUrl,
        steamStoreUrl: `https://store.steampowered.com/app/${appId}/`,
        steamDbUrl: `https://steamdb.info/app/${appId}/`
      });
    }

    return rows;
  }

  function classifyRow(row) {
    const prev = state.seenApps[row.appId];
    if (!prev) {
      return { ...row, status: "new", prevDiscount: null, prevPrice: null };
    }
    const isDeeperDiscount = row.discount > (prev.discount || 0);
    const isCheaperPrice =
      row.priceNum !== null &&
      prev.price !== null &&
      row.priceNum < prev.price &&
      row.discount >= (prev.discount || 0);

    if (isDeeperDiscount || isCheaperPrice) {
      return {
        ...row,
        status: "better_deal",
        prevDiscount: prev.discount,
        prevPrice: prev.price
      };
    }
    return { ...row, status: "seen", prevDiscount: prev.discount, prevPrice: prev.price };
  }

  function findAnchorIndex(queue) {
    const anchor = state.anchors[getFilterKey()];
    if (!anchor) return 0;

    const exact = queue.findIndex((item) => item.appId === anchor.lastAppId);
    if (exact !== -1) return exact;

    if (Array.isArray(anchor.neighbors)) {
      for (const nId of anchor.neighbors) {
        const idx = queue.findIndex((item) => item.appId === nId);
        if (idx !== -1) return idx;
      }
    }
    return 0;
  }

  function rebuildQueue(preserveAppId = null) {
    state.allRows = parseSteamDbSalesRows().map(classifyRow);
    const filtered = state.settings.onlyUnseen
      ? state.allRows.filter((r) => r.status === "new" || r.status === "better_deal")
      : state.allRows;

    state.queue = filtered;

    if (preserveAppId) {
      const keepIdx = state.queue.findIndex((r) => r.appId === preserveAppId);
      state.currentIndex = keepIdx !== -1 ? keepIdx : 0;
    } else if (!state.settings.onlyUnseen) {
      state.currentIndex = findAnchorIndex(state.queue);
    } else {
      state.currentIndex = 0;
    }

    updateFabBadge();
  }

  function updateFabBadge() {
    if (!els.fabBadge) return;
    const rows = state.allRows.length ? state.allRows : parseSteamDbSalesRows().map(classifyRow);
    const unseenCount = rows.filter((r) => r.status === "new" || r.status === "better_deal").length;
    if (unseenCount === 0 && rows.length > 0 && findNextPageBtn()) {
      els.fabBadge.textContent = "下页待刷";
    } else {
      els.fabBadge.textContent = `${unseenCount} 条未刷`;
    }
  }

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  }

  function createUI() {
    // Floating Launch Button
    const fab = document.createElement("button");
    fab.className = "sdb-reels-fab";
    fab.type = "button";
    fab.innerHTML = `<span>▶ 刷游模式</span><span class="sdb-reels-fab-badge">0 条未刷</span>`;
    fab.addEventListener("click", openOverlay);
    document.body.appendChild(fab);
    els.fab = fab;
    els.fabBadge = fab.querySelector(".sdb-reels-fab-badge");

    // Fullscreen Overlay
    const overlay = document.createElement("div");
    overlay.className = "sdb-reels-overlay";
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="sdb-reels-topbar">
        <div class="sdb-reels-topbar-left">
          <span class="sdb-reels-brand">SteamDB 刷游模式</span>
          <span class="sdb-reels-stats"></span>
        </div>
        <div class="sdb-reels-topbar-actions">
          <button type="button" class="sdb-reels-pill-btn" data-act="toggle-unseen"></button>
          <button type="button" class="sdb-reels-pill-btn" data-act="toggle-autoplay"></button>
          <button type="button" class="sdb-reels-pill-btn" data-act="toggle-mute"></button>
          <button type="button" class="sdb-reels-pill-btn" data-act="toggle-bookmarks"></button>
          <button type="button" class="sdb-reels-pill-btn is-danger" data-act="reset-seen">重置已刷</button>
          <button type="button" class="sdb-reels-pill-btn" data-act="close">退出 (ESC)</button>
        </div>
      </div>

      <div class="sdb-reels-stage">
        <div class="sdb-reels-viewport">
          <div class="sdb-reels-card">
          <div class="sdb-reels-media">
            <iframe class="sdb-reels-player-frame" allow="autoplay; fullscreen"></iframe>
            <img class="sdb-reels-poster" alt="" hidden />
            <button type="button" class="sdb-reels-media-arrow is-prev" data-act="media-prev" title="上一张/上一个 (←)" hidden>‹</button>
            <button type="button" class="sdb-reels-media-arrow is-next" data-act="media-next" title="下一张/下一个 (→)" hidden>›</button>
            <div class="sdb-reels-media-top">
              <span class="sdb-reels-media-badge"></span>
              <div class="sdb-reels-trailer-tabs"></div>
            </div>
            <div class="sdb-reels-loading" hidden>
              <span>正在加载 Steam 宣传图与视频…</span>
            </div>
          </div>

          <div class="sdb-reels-info">
            <div class="sdb-reels-header-row">
              <div class="sdb-reels-title-block">
                <div class="sdb-reels-title-line">
                  <h2 class="sdb-reels-title"></h2>
                  <span class="sdb-reels-badge-better" hidden></span>
                  <span class="sdb-reels-badge-low" hidden>史低</span>
                </div>
                <div class="sdb-reels-meta"></div>
              </div>
              <div class="sdb-reels-price-box">
                <div class="sdb-reels-discount"></div>
                <div class="sdb-reels-prices">
                  <div class="sdb-reels-orig-price"></div>
                  <div class="sdb-reels-final-price"></div>
                </div>
              </div>
            </div>
            <div class="sdb-reels-tags"></div>
            <p class="sdb-reels-desc"></p>
            <div class="sdb-reels-actions">
              <a class="sdb-reels-btn-primary" target="_blank" rel="noopener noreferrer">在 Steam 商店打开</a>
              <button type="button" class="sdb-reels-btn-secondary sdb-reels-btn-cart" data-act="add-to-cart">🛒 加购物车</button>
              <a class="sdb-reels-btn-secondary" data-act="steamdb-link" target="_blank" rel="noopener noreferrer">SteamDB</a>
              <button type="button" class="sdb-reels-btn-secondary sdb-reels-btn-bookmark" data-act="bookmark">☆ 收藏</button>
            </div>
          </div>
          </div>
        </div>

        <div class="sdb-reels-empty" hidden>
          <h3>当前页已全部刷完 🎉</h3>
          <p>你可以加载 SteamDB 下一页继续刷，或关闭「只看未刷」重温当前页。</p>
          <div style="display:flex;gap:10px;justify-content:center;margin-top:12px;">
            <button type="button" class="sdb-reels-pill-btn is-active" data-act="next-page-from-empty" hidden>加载下一页</button>
            <button type="button" class="sdb-reels-pill-btn" data-act="show-all-from-empty">查看全部游戏</button>
          </div>
        </div>

        <div class="sdb-reels-nav">
          <button type="button" class="sdb-reels-nav-btn" data-act="prev" title="上一个 (↑)">↑</button>
          <div class="sdb-reels-counter">0 / 0</div>
          <button type="button" class="sdb-reels-nav-btn" data-act="next" title="下一个 (↓)">↓</button>
          <div class="sdb-reels-nav-hint">滚轮 / ↑↓<br/>切换</div>
        </div>
      </div>

      <div class="sdb-reels-drawer" hidden>
        <div class="sdb-reels-drawer-head">
          <span>我的收藏夹</span>
          <button type="button" class="sdb-reels-pill-btn" data-act="close-drawer">关闭</button>
        </div>
        <div class="sdb-reels-drawer-list"></div>
      </div>
    `;

    document.body.appendChild(overlay);
    els.overlay = overlay;
    els.stats = overlay.querySelector(".sdb-reels-stats");
    els.viewport = overlay.querySelector(".sdb-reels-viewport");
    els.card = overlay.querySelector(".sdb-reels-card");
    els.empty = overlay.querySelector(".sdb-reels-empty");
    els.emptyTitle = els.empty.querySelector("h3");
    els.emptyNextPageBtn = els.empty.querySelector('[data-act="next-page-from-empty"]');
    els.nav = overlay.querySelector(".sdb-reels-nav");
    els.playerFrame = overlay.querySelector(".sdb-reels-player-frame");
    els.playerFrame.src = chrome.runtime.getURL("player.html");
    els.playerFrame.addEventListener("load", () => {
      state.playerReady = true;
      if (state.pendingPlayerMsg) {
        postToPlayer(state.pendingPlayerMsg);
        state.pendingPlayerMsg = null;
      }
    });
    els.poster = overlay.querySelector(".sdb-reels-poster");
    els.mediaPrevBtn = overlay.querySelector('[data-act="media-prev"]');
    els.mediaNextBtn = overlay.querySelector('[data-act="media-next"]');
    els.mediaBadge = overlay.querySelector(".sdb-reels-media-badge");
    els.trailerTabs = overlay.querySelector(".sdb-reels-trailer-tabs");
    els.loading = overlay.querySelector(".sdb-reels-loading");
    els.title = overlay.querySelector(".sdb-reels-title");
    els.badgeBetter = overlay.querySelector(".sdb-reels-badge-better");
    els.badgeLow = overlay.querySelector(".sdb-reels-badge-low");
    els.meta = overlay.querySelector(".sdb-reels-meta");
    els.discount = overlay.querySelector(".sdb-reels-discount");
    els.origPrice = overlay.querySelector(".sdb-reels-orig-price");
    els.finalPrice = overlay.querySelector(".sdb-reels-final-price");
    els.tags = overlay.querySelector(".sdb-reels-tags");
    els.desc = overlay.querySelector(".sdb-reels-desc");
    els.steamLink = overlay.querySelector(".sdb-reels-btn-primary");
    els.cartBtn = overlay.querySelector('[data-act="add-to-cart"]');
    els.steamDbLink = overlay.querySelector('[data-act="steamdb-link"]');
    els.bookmarkBtn = overlay.querySelector('[data-act="bookmark"]');
    els.counter = overlay.querySelector(".sdb-reels-counter");
    els.prevBtn = overlay.querySelector('[data-act="prev"]');
    els.nextBtn = overlay.querySelector('[data-act="next"]');
    els.drawer = overlay.querySelector(".sdb-reels-drawer");
    els.drawerList = overlay.querySelector(".sdb-reels-drawer-list");

    els.btnUnseen = overlay.querySelector('[data-act="toggle-unseen"]');
    els.btnAuto = overlay.querySelector('[data-act="toggle-autoplay"]');
    els.btnMuteTop = overlay.querySelector('[data-act="toggle-mute"]');
    els.btnBookmarksTop = overlay.querySelector('[data-act="toggle-bookmarks"]');

    bindUIEvents();
  }

  function findNextPageBtn() {
    const candidates = [
      ".dt-paging-button.next:not(.disabled):not([aria-disabled='true'])",
      ".paginate_button.next:not(.disabled)",
      "button[aria-label='Next']:not(:disabled)",
      "a[aria-label='Next']:not(.disabled)"
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) return el;
    }
    return null;
  }

  function getPageInfoLabel() {
    const infoEl = document.querySelector(".dt-info, .dataTables_info");
    const raw = infoEl?.textContent?.trim() || "";
    const m = raw.match(/Showing\s+([\d,]+)\s+to\s+([\d,]+)\s+of\s+([\d,]+)/i);
    if (m) return `本页 ${m[1]}-${m[2]} / 总共 ${m[3]}`;
    return `本页 ${state.allRows.length}`;
  }

  function syncTopbarButtons() {
    const newCount = state.allRows.filter((r) => r.status === "new").length;
    const betterCount = state.allRows.filter((r) => r.status === "better_deal").length;
    els.stats.textContent = `未刷 ${newCount} · 更低折扣 ${betterCount} · ${getPageInfoLabel()}`;

    els.btnUnseen.textContent = `只看未刷: ${state.settings.onlyUnseen ? "开" : "关"}`;
    els.btnUnseen.classList.toggle("is-active", state.settings.onlyUnseen);

    els.btnAuto.textContent = `自动播放: ${state.settings.autoPlay ? "开" : "关"}`;
    els.btnAuto.classList.toggle("is-active", state.settings.autoPlay);

    els.btnMuteTop.textContent = `静音: ${state.settings.muted ? "开" : "关"}`;
    els.btnMuteTop.classList.toggle("is-active", state.settings.muted);

    const bmCount = Object.keys(state.bookmarks).length;
    els.btnBookmarksTop.textContent = `收藏夹 (${bmCount})`;
  }

  function markItemSeen(item) {
    if (!item) return;
    state.seenApps[item.appId] = {
      discount: item.discount,
      price: item.priceNum,
      seenAt: Date.now(),
      title: item.title
    };
    saveKey(STORAGE_KEYS.SEEN, state.seenApps);

    const neighbors = [];
    const idx = state.queue.findIndex((q) => q.appId === item.appId);
    if (idx !== -1) {
      if (state.queue[idx + 1]) neighbors.push(state.queue[idx + 1].appId);
      if (state.queue[idx - 1]) neighbors.push(state.queue[idx - 1].appId);
    }
    state.anchors[getFilterKey()] = {
      lastAppId: item.appId,
      neighbors,
      updatedAt: Date.now()
    };
    saveKey(STORAGE_KEYS.ANCHORS, state.anchors);
  }

  function scheduleSeenMark(item) {
    clearTimeout(state.seenTimer);
    state.seenTimer = setTimeout(() => {
      if (state.isOpen && state.queue[state.currentIndex]?.appId === item.appId) {
        markItemSeen(item);
      }
    }, 900);
  }

  function preloadImage(url) {
    if (!url || state.preloadedImages.has(url)) return;
    state.preloadedImages.add(url);
    if (state.preloadedImages.size > 120) {
      const first = state.preloadedImages.values().next().value;
      state.preloadedImages.delete(first);
    }
    const img = new Image();
    img.decoding = "async";
    img.src = url;
  }

  function preloadOneItem(item) {
    if (!item) return;
    preloadImage(item.thumbUrl);
    if (state.detailsCache.has(item.appId)) {
      const cached = state.detailsCache.get(item.appId);
      cached.screenshots?.slice(0, 2).forEach((s) => preloadImage(s.full || s.thumbnail));
      preloadImage(cached.headerImage);
      return;
    }
    chrome.runtime.sendMessage(
      { type: "FETCH_APP_DETAILS", appId: item.appId, cc: getCc(), lang: "schinese" },
      (resp) => {
        if (resp?.ok && resp.data) {
          state.detailsCache.set(item.appId, resp.data);
          resp.data.screenshots?.slice(0, 2).forEach((s) => preloadImage(s.full || s.thumbnail));
          preloadImage(resp.data.headerImage);
        }
      }
    );
  }

  function schedulePreload(baseIndex) {
    clearTimeout(state.preloadTimer);
    state.preloadTimer = setTimeout(() => {
      preloadOneItem(state.queue[baseIndex + 1]);
      setTimeout(() => {
        if (state.isOpen) preloadOneItem(state.queue[baseIndex + 2]);
      }, 350);
    }, 300);
  }

  function postToPlayer(msg) {
    const payload = { target: "sdb-reels-player", ...msg };
    if (!state.playerReady || !els.playerFrame?.contentWindow) {
      state.pendingPlayerMsg = msg;
      return;
    }
    els.playerFrame.contentWindow.postMessage(payload, "*");
  }

  function buildMediaItems(details, item) {
    const screenshots = details?.screenshots || [];
    const movies = details?.movies || [];
    const list = [];

    // 宣传图在前
    screenshots.forEach((s, i) => {
      list.push({
        kind: "image",
        url: s.full || s.thumbnail,
        label: `宣传图 ${i + 1}/${screenshots.length}`
      });
    });

    if (list.length === 0 && (details?.headerImage || item?.thumbUrl)) {
      list.push({
        kind: "image",
        url: details?.headerImage || item.thumbUrl,
        label: "封面图"
      });
    }

    // 宣传片在最后
    movies.forEach((m, i) => {
      list.push({
        kind: "video",
        movie: m,
        posterUrl: m.thumbnail || details?.headerImage || item.thumbUrl,
        label: `宣传片 ${i + 1}/${movies.length}`
      });
    });

    return list;
  }

  function renderMedia(details, item) {
    const items = buildMediaItems(details, item);
    state.mediaItems = items;
    els.trailerTabs.innerHTML = "";

    if (!items.length) {
      postToPlayer({ type: "STOP" });
      els.playerFrame.hidden = true;
      els.poster.hidden = false;
      els.poster.src = item.thumbUrl;
      els.mediaBadge.textContent = "封面预览";
      els.mediaPrevBtn.hidden = true;
      els.mediaNextBtn.hidden = true;
      return;
    }

    const idx = Math.max(0, Math.min(state.mediaIndex, items.length - 1));
    state.mediaIndex = idx;
    const current = items[idx];

    const showArrows = items.length > 1;
    els.mediaPrevBtn.hidden = !showArrows;
    els.mediaNextBtn.hidden = !showArrows;

    els.mediaBadge.textContent = `${current.label} · 共 ${items.length} 项`;

    // Show quick switcher pills (compact: up to 8 pills, or window around current)
    const maxPills = 8;
    const start = items.length > maxPills ? Math.max(0, Math.min(idx - 3, items.length - maxPills)) : 0;
    const end = Math.min(items.length, start + maxPills);
    for (let i = start; i < end; i++) {
      const mItem = items[i];
      const b = document.createElement("button");
      b.type = "button";
      b.className = `sdb-reels-trailer-btn${i === idx ? " is-active" : ""}`;
      b.textContent = mItem.kind === "video" ? "▶" : `${i + 1}`;
      b.title = mItem.label;
      b.onclick = () => {
        state.mediaIndex = i;
        renderMedia(state.currentDetails, item);
      };
      els.trailerTabs.appendChild(b);
    }

    if (current.kind === "video") {
      els.poster.hidden = true;
      els.poster.removeAttribute("src");
      els.playerFrame.hidden = false;
      postToPlayer({
        type: "LOAD_MEDIA",
        videoUrl: current.movie.videoUrl,
        hdUrl: current.movie.hdUrl,
        posterUrl: current.posterUrl,
        autoPlay: state.settings.autoPlay,
        muted: state.settings.muted
      });
    } else {
      postToPlayer({ type: "STOP" });
      els.playerFrame.hidden = true;
      els.poster.hidden = false;
      els.poster.removeAttribute("src");
      els.poster.src = current.url;
    }
  }

  function stepMedia(delta) {
    if (!state.mediaItems.length || state.mediaItems.length <= 1) return;
    state.mediaIndex = (state.mediaIndex + delta + state.mediaItems.length) % state.mediaItems.length;
    renderMedia(state.currentDetails, state.queue[state.currentIndex]);
  }

  async function renderCurrentCard() {
    syncTopbarButtons();

    if (!state.queue.length) {
      els.viewport.hidden = true;
      els.nav.hidden = true;
      els.empty.hidden = false;
      const hasNext = Boolean(findNextPageBtn());
      els.emptyNextPageBtn.hidden = !hasNext;
      els.emptyTitle.textContent = hasNext ? "本页 100 条已刷完 🎉" : "全部页面已刷完 🎉";
      postToPlayer({ type: "STOP" });
      return;
    }

    els.viewport.hidden = false;
    els.nav.hidden = false;
    els.empty.hidden = true;

    const item = state.queue[state.currentIndex];
    state.mediaIndex = 0;
    state.mediaItems = [];
    state.currentDetails = null;

    // Navigation & Counter
    els.counter.textContent = `${state.currentIndex + 1} / ${state.queue.length}`;
    els.prevBtn.disabled = state.currentIndex <= 0;
    els.nextBtn.disabled =
      state.currentIndex >= state.queue.length - 1 && !findNextPageBtn();

    // Immediate render from SteamDB row
    els.title.textContent = item.title;
    els.discount.textContent = item.discountText || "特惠";
    els.origPrice.textContent = "";
    els.finalPrice.textContent = item.priceText || "--";
    els.meta.textContent = [item.ratingText ? `${item.ratingText} 好评` : ""]
      .filter(Boolean)
      .join(" · ");
    els.tags.innerHTML = "";
    els.desc.textContent = "正在获取 Steam 中文介绍…";

    if (item.status === "better_deal") {
      els.badgeBetter.hidden = false;
      els.badgeBetter.textContent = `更低折扣：上次 -${item.prevDiscount}% → 现在 -${item.discount}%`;
    } else {
      els.badgeBetter.hidden = true;
    }

    els.badgeLow.hidden = !item.isHistoricalLow;

    els.steamLink.href = item.steamStoreUrl;
    els.steamDbLink.href = item.steamDbUrl;

    const isSaved = Boolean(state.bookmarks[item.appId]);
    els.bookmarkBtn.textContent = isSaved ? "★ 已收藏" : "☆ 收藏";
    els.bookmarkBtn.classList.toggle("is-saved", isSaved);

    const isInCart = state.cartAdded.has(item.appId);
    els.cartBtn.disabled = false;
    els.cartBtn.textContent = isInCart ? "✓ 已加购物车" : "🛒 加购物车";
    els.cartBtn.classList.toggle("is-added", isInCart);

    const applyDetails = (d) => {
      state.currentDetails = d;
      if (d.name) {
        els.title.textContent = d.name;
      }
      if (d.priceOverview) {
        if (d.priceOverview.initialFormatted) {
          els.origPrice.textContent = d.priceOverview.initialFormatted;
        }
        if (d.priceOverview.finalFormatted) {
          els.finalPrice.textContent = d.priceOverview.finalFormatted;
        }
      }
      const metaParts = [
        item.ratingText ? `${item.ratingText} 好评` : "",
        d.releaseDate ? `发售: ${d.releaseDate}` : ""
      ].filter(Boolean);
      els.meta.textContent = metaParts.join(" · ");

      els.tags.innerHTML = (d.genres || [])
        .slice(0, 6)
        .map((g) => `<span class="sdb-reels-tag">${g}</span>`)
        .join("");

      els.desc.textContent = d.shortDescription || "暂无中文简介。";

      renderMedia(d, item);
    };

    scheduleSeenMark(item);
    schedulePreload(state.currentIndex);

    // If already preloaded in local cache, render synchronously (0ms, no old-image flash)
    const cachedDetails = state.detailsCache.get(item.appId);
    if (cachedDetails) {
      els.loading.hidden = true;
      applyDetails(cachedDetails);
      return;
    }

    // Show fresh poster (clear previous src first so old image never lingers)
    postToPlayer({ type: "STOP" });
    els.playerFrame.hidden = true;
    els.poster.hidden = false;
    els.poster.removeAttribute("src");
    els.poster.src = item.thumbUrl;
    els.mediaPrevBtn.hidden = true;
    els.mediaNextBtn.hidden = true;
    els.trailerTabs.innerHTML = "";
    els.mediaBadge.textContent = "加载中…";
    els.loading.hidden = false;

    const requestAppId = item.appId;
    chrome.runtime.sendMessage(
      { type: "FETCH_APP_DETAILS", appId: requestAppId, cc: getCc(), lang: "schinese" },
      (resp) => {
        // Ignore stale callback if user already scrolled away
        if (!state.isOpen || state.queue[state.currentIndex]?.appId !== requestAppId) {
          return;
        }
        els.loading.hidden = true;

        if (!resp || !resp.ok || !resp.data) {
          els.desc.textContent = resp?.error || "暂未获取到 Steam 商店详情，可点击下方按钮前往商店查看。";
          els.mediaBadge.textContent = "封面预览";
          return;
        }

        state.detailsCache.set(requestAppId, resp.data);
        applyDetails(resp.data);
      }
    );
  }

  function createCardGhost() {
    const oldGhost = els.viewport.querySelector(".sdb-reels-card-ghost");
    if (oldGhost) oldGhost.remove();

    const ghost = els.card.cloneNode(true);
    ghost.classList.add("sdb-reels-card-ghost");
    const ghostFrame = ghost.querySelector(".sdb-reels-player-frame");
    if (ghostFrame) {
      const img = document.createElement("img");
      img.className = "sdb-reels-poster";
      const curItem = state.queue[state.currentIndex];
      img.src =
        state.currentDetails?.screenshots?.[0]?.full ||
        state.currentDetails?.headerImage ||
        curItem?.thumbUrl ||
        "";
      ghostFrame.replaceWith(img);
    }
    return ghost;
  }

  async function advanceSteamDbPage(maxHops = 5) {
    if (state.isPaging) return false;
    state.isPaging = true;
    try {
      for (let hop = 0; hop < maxHops; hop++) {
        const nextBtn = findNextPageBtn();
        if (!nextBtn) return false;

        const prevFirstId = state.allRows[0]?.appId || "";
        els.stats.textContent = "正在加载 SteamDB 下一页…";
        nextBtn.click();

        // Wait for SteamDB DataTables to swap rows
        let changed = false;
        for (let t = 0; t < 30; t++) {
          await new Promise((r) => setTimeout(r, 100));
          const rows = parseSteamDbSalesRows();
          if (rows.length > 0 && rows[0].appId !== prevFirstId) {
            changed = true;
            break;
          }
        }
        if (!changed) return false;

        rebuildQueue();
        if (state.queue.length > 0) {
          state.currentIndex = 0;
          return true;
        }
      }
      return false;
    } finally {
      state.isPaging = false;
    }
  }

  async function step(delta) {
    if (!state.queue.length || state.isPaging) return;
    const nextIdx = state.currentIndex + delta;
    if (nextIdx < 0) return;

    if (nextIdx >= state.queue.length) {
      if (delta > 0 && findNextPageBtn()) {
        markItemSeen(state.queue[state.currentIndex]);
        const loaded = await advanceSteamDbPage();
        if (loaded) {
          renderCurrentCard();
        } else {
          state.queue = [];
          renderCurrentCard();
        }
      }
      return;
    }

    const ghost = createCardGhost();
    els.viewport.appendChild(ghost);

    markItemSeen(state.queue[state.currentIndex]);
    state.currentIndex = nextIdx;

    // Position incoming card off-screen before rendering
    els.card.style.transition = "none";
    els.card.style.transform = `translateY(${delta > 0 ? "100%" : "-100%"})`;
    els.card.style.opacity = "0.55";

    renderCurrentCard();

    // Force layout reflow so the starting transform is committed
    void els.card.offsetHeight;

    requestAnimationFrame(() => {
      const easing = "transform 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 280ms ease";
      els.card.style.transition = easing;
      els.card.style.transform = "translateY(0)";
      els.card.style.opacity = "1";

      ghost.style.transition = easing;
      ghost.style.transform = `translateY(${delta > 0 ? "-100%" : "100%"})`;
      ghost.style.opacity = "0.2";
    });

    setTimeout(() => {
      ghost.remove();
    }, 300);
  }

  function renderBookmarksDrawer() {
    const list = Object.values(state.bookmarks).sort((a, b) => b.savedAt - a.savedAt);
    if (!list.length) {
      els.drawerList.innerHTML = `<div style="padding:16px;text-align:center;color:#8fa3b8;font-size:13px;">还没有收藏任何游戏</div>`;
      return;
    }

    els.drawerList.innerHTML = "";
    for (const bm of list) {
      const row = document.createElement("div");
      row.className = "sdb-reels-bookmark-item";
      row.innerHTML = `
        <div class="sdb-reels-bookmark-main">
          <div class="sdb-reels-bookmark-title">${bm.title}</div>
          <div class="sdb-reels-bookmark-sub">-${bm.discount}% · ${bm.priceText || ""}</div>
        </div>
        <a class="sdb-reels-pill-btn" href="https://store.steampowered.com/app/${bm.appId}/" target="_blank" rel="noopener noreferrer">商店</a>
        <button type="button" class="sdb-reels-pill-btn is-danger" data-remove="${bm.appId}">移除</button>
      `;
      row.querySelector("[data-remove]").onclick = async () => {
        delete state.bookmarks[bm.appId];
        await saveKey(STORAGE_KEYS.BOOKMARKS, state.bookmarks);
        renderBookmarksDrawer();
        syncTopbarButtons();
        if (state.queue[state.currentIndex]?.appId === bm.appId) {
          els.bookmarkBtn.textContent = "☆ 收藏";
          els.bookmarkBtn.classList.remove("is-saved");
        }
      };
      els.drawerList.appendChild(row);
    }
  }

  async function openOverlay() {
    rebuildQueue();
    state.isOpen = true;
    els.overlay.hidden = false;
    document.documentElement.style.overflow = "hidden";
    if (!state.queue.length && state.settings.onlyUnseen && findNextPageBtn()) {
      await advanceSteamDbPage();
    }
    renderCurrentCard();
  }

  function closeOverlay() {
    clearTimeout(state.seenTimer);
    clearTimeout(state.preloadTimer);
    if (state.queue[state.currentIndex]) {
      markItemSeen(state.queue[state.currentIndex]);
    }
    state.isOpen = false;
    state.drawerOpen = false;
    els.drawer.hidden = true;
    postToPlayer({ type: "STOP" });
    els.overlay.hidden = true;
    document.documentElement.style.overflow = "";
    rebuildQueue();
  }

  function togglePlayPause() {
    if (els.playerFrame.hidden) return;
    postToPlayer({ type: "TOGGLE_PLAY" });
  }

  async function toggleMute() {
    state.settings.muted = !state.settings.muted;
    postToPlayer({ type: "SET_MUTED", muted: state.settings.muted });
    await saveKey(STORAGE_KEYS.SETTINGS, state.settings);
    syncTopbarButtons();
  }

  function bindUIEvents() {
    els.overlay.addEventListener("click", async (e) => {
      const actEl = e.target.closest("[data-act]");
      if (!actEl) {
        if (e.target === els.overlay) closeOverlay();
        return;
      }
      const act = actEl.getAttribute("data-act");
      switch (act) {
        case "close":
          closeOverlay();
          break;
        case "prev":
          step(-1);
          break;
        case "next":
          step(1);
          break;
        case "media-prev":
          stepMedia(-1);
          break;
        case "media-next":
          stepMedia(1);
          break;
        case "play-pause":
          togglePlayPause();
          break;
        case "mute-btn":
        case "toggle-mute":
          await toggleMute();
          break;
        case "toggle-autoplay":
          state.settings.autoPlay = !state.settings.autoPlay;
          postToPlayer({ type: "SET_AUTOPLAY", autoPlay: state.settings.autoPlay });
          await saveKey(STORAGE_KEYS.SETTINGS, state.settings);
          syncTopbarButtons();
          break;
        case "toggle-unseen": {
          const curId = state.queue[state.currentIndex]?.appId || null;
          state.settings.onlyUnseen = !state.settings.onlyUnseen;
          await saveKey(STORAGE_KEYS.SETTINGS, state.settings);
          rebuildQueue(curId);
          renderCurrentCard();
          break;
        }
        case "show-all-from-empty":
          state.settings.onlyUnseen = false;
          await saveKey(STORAGE_KEYS.SETTINGS, state.settings);
          rebuildQueue();
          renderCurrentCard();
          break;
        case "next-page-from-empty":
          if (await advanceSteamDbPage()) {
            renderCurrentCard();
          }
          break;
        case "reset-seen":
          if (confirm("确定要清空所有已刷记录吗？清空后所有游戏会重新进入未刷列表。")) {
            state.seenApps = {};
            state.anchors = {};
            await saveKey(STORAGE_KEYS.SEEN, {});
            await saveKey(STORAGE_KEYS.ANCHORS, {});
            rebuildQueue();
            renderCurrentCard();
          }
          break;
        case "add-to-cart": {
          const item = state.queue[state.currentIndex];
          if (!item || els.cartBtn.disabled) break;
          els.cartBtn.disabled = true;
          els.cartBtn.textContent = "加入中…";
          const subId = state.currentDetails?.defaultSubId || null;
          chrome.runtime.sendMessage(
            { type: "ADD_TO_CART", appId: item.appId, subId, cc: getCc() },
            (resp) => {
              if (!state.isOpen || state.queue[state.currentIndex]?.appId !== item.appId) return;
              els.cartBtn.disabled = false;
              if (resp?.ok) {
                state.cartAdded.add(item.appId);
                els.cartBtn.textContent = "✓ 已加购物车";
                els.cartBtn.classList.add("is-added");
              } else {
                els.cartBtn.textContent = "🛒 加购物车";
                if (resp?.needLogin) {
                  if (confirm(`${resp.error}\n\n是否现在打开 Steam 登录页？`)) {
                    window.open("https://store.steampowered.com/login/", "_blank", "noopener");
                  }
                } else {
                  alert(resp?.error || "加入购物车失败，请前往 Steam 商店页面手动添加。");
                }
              }
            }
          );
          break;
        }
        case "bookmark": {
          const item = state.queue[state.currentIndex];
          if (!item) break;
          if (state.bookmarks[item.appId]) {
            delete state.bookmarks[item.appId];
            els.bookmarkBtn.textContent = "☆ 收藏";
            els.bookmarkBtn.classList.remove("is-saved");
          } else {
            state.bookmarks[item.appId] = {
              appId: item.appId,
              title: els.title.textContent || item.title,
              discount: item.discount,
              priceText: els.finalPrice.textContent || item.priceText,
              savedAt: Date.now()
            };
            els.bookmarkBtn.textContent = "★ 已收藏";
            els.bookmarkBtn.classList.add("is-saved");
          }
          await saveKey(STORAGE_KEYS.BOOKMARKS, state.bookmarks);
          syncTopbarButtons();
          if (state.drawerOpen) renderBookmarksDrawer();
          break;
        }
        case "toggle-bookmarks":
          state.drawerOpen = !state.drawerOpen;
          els.drawer.hidden = !state.drawerOpen;
          if (state.drawerOpen) renderBookmarksDrawer();
          break;
        case "close-drawer":
          state.drawerOpen = false;
          els.drawer.hidden = true;
          break;
      }
    });

    // Listen to events from isolated player iframe
    window.addEventListener("message", async (e) => {
      const msg = e.data;
      if (!msg || msg.source !== "sdb-reels-player") return;
      if (msg.event === "muted_fallback") {
        state.settings.muted = true;
        await saveKey(STORAGE_KEYS.SETTINGS, state.settings);
        syncTopbarButtons();
      } else if (msg.event === "mute_changed") {
        state.settings.muted = Boolean(msg.muted);
        await saveKey(STORAGE_KEYS.SETTINGS, state.settings);
        syncTopbarButtons();
      } else if (msg.event === "ended") {
        if (state.mediaItems.length > 1) {
          stepMedia(1);
        } else if (state.currentDetails) {
          renderMedia(state.currentDetails, state.queue[state.currentIndex]);
        }
      }
    });

    // Wheel navigation with debounce
    els.overlay.addEventListener(
      "wheel",
      (e) => {
        if (!state.isOpen) return;
        if (e.target.closest(".sdb-reels-desc, .sdb-reels-drawer")) return;
        e.preventDefault();
        const now = Date.now();
        if (now < state.wheelLockUntil) return;
        if (Math.abs(e.deltaY) < 18) return;
        state.wheelLockUntil = now + 320;
        step(e.deltaY > 0 ? 1 : -1);
      },
      { passive: false }
    );

    // Keyboard navigation
    window.addEventListener("keydown", (e) => {
      if (!state.isOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeOverlay();
      } else if (e.key === "ArrowDown" || e.key === "PageDown" || e.key === "j") {
        e.preventDefault();
        step(1);
      } else if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "k") {
        e.preventDefault();
        step(-1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepMedia(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepMedia(1);
      } else if (e.key === " ") {
        e.preventDefault();
        togglePlayPause();
      } else if (e.key === "m" || e.key === "M") {
        e.preventDefault();
        toggleMute();
      }
    });
  }

  async function init() {
    await loadStorage();
    createUI();
    rebuildQueue();

    // Retry briefly if SteamDB table renders asynchronously after document_idle
    if (state.allRows.length === 0) {
      setTimeout(() => !state.isOpen && rebuildQueue(), 600);
      setTimeout(() => !state.isOpen && rebuildQueue(), 1600);
    }

    // Update badge if SteamDB table updates dynamically (e.g. pagination or filter change)
    const observer = new MutationObserver(() => {
      if (!state.isOpen) {
        state.allRows = parseSteamDbSalesRows().map(classifyRow);
        updateFabBadge();
      }
    });
    const tableContainer = document.querySelector(".table-sales, main, #main") || document.body;
    observer.observe(tableContainer, { childList: true, subtree: true });
  }

  init();
})();
