const STORAGE_KEYS = {
  SEEN: "sdb_reels_seen_apps",
  BOOKMARKS: "sdb_reels_bookmarks",
  ANCHORS: "sdb_reels_anchors"
};

async function refreshStats() {
  const data = await chrome.storage.local.get([STORAGE_KEYS.SEEN, STORAGE_KEYS.BOOKMARKS]);
  const seen = data[STORAGE_KEYS.SEEN] || {};
  const bookmarks = data[STORAGE_KEYS.BOOKMARKS] || {};
  document.getElementById("seenCount").textContent = Object.keys(seen).length;
  document.getElementById("bookmarkCount").textContent = Object.keys(bookmarks).length;
}

document.getElementById("openSteamDb").addEventListener("click", () => {
  chrome.tabs.create({
    url: "https://steamdb.info/sales/?cc=cn&min_discount=50&min_rating=0&min_reviews=500"
  });
});

document.getElementById("clearSeen").addEventListener("click", async () => {
  await chrome.storage.local.set({
    [STORAGE_KEYS.SEEN]: {},
    [STORAGE_KEYS.ANCHORS]: {}
  });
  await refreshStats();
});

refreshStats();
