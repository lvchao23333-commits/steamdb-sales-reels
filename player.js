(() => {
  const video = document.getElementById("video");
  const playBtn = document.getElementById("playBtn");
  const muteBtn = document.getElementById("muteBtn");
  const progressWrap = document.getElementById("progressWrap");
  const progressFill = document.getElementById("progressFill");
  const timeLabel = document.getElementById("timeLabel");
  const statusEl = document.getElementById("status");

  let hlsInstance = null;
  let currentAutoPlay = true;
  let currentMuted = false;

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  }

  function notifyParent(payload) {
    window.parent.postMessage({ source: "sdb-reels-player", ...payload }, "*");
  }

  function destroyHls() {
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch (_) {}
      hlsInstance = null;
    }
  }

  function syncMuteUI() {
    muteBtn.textContent = video.muted ? "🔇" : "🔊";
  }

  function syncPlayUI() {
    playBtn.textContent = video.paused ? "▶" : "❚❚";
  }

  function attemptPlay() {
    if (!currentAutoPlay) {
      syncPlayUI();
      return;
    }
    video.muted = currentMuted;
    syncMuteUI();
    const p = video.play();
    if (p && typeof p.then === "function") {
      p.then(() => {
        syncPlayUI();
      }).catch(() => {
        // Fallback to muted autoplay if Chrome blocks unmuted autoplay
        if (!video.muted) {
          video.muted = true;
          currentMuted = true;
          syncMuteUI();
          notifyParent({ event: "muted_fallback" });
          video
            .play()
            .then(syncPlayUI)
            .catch(() => {
              syncPlayUI();
            });
        } else {
          syncPlayUI();
        }
      });
    }
  }

  function loadMedia({ videoUrl, hdUrl, posterUrl, autoPlay, muted }) {
    destroyHls();
    statusEl.hidden = true;
    statusEl.textContent = "";
    currentAutoPlay = Boolean(autoPlay);
    currentMuted = Boolean(muted);

    video.pause();
    video.removeAttribute("src");
    video.load();
    video.poster = posterUrl || "";
    video.muted = currentMuted;
    syncMuteUI();
    progressFill.style.width = "0%";
    timeLabel.textContent = "0:00 / 0:00";

    if (!videoUrl) return;

    const isHls = /\.m3u8(\?|$)/i.test(videoUrl);
    if (isHls && window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        enableWorker: false,
        lowLatencyMode: false
      });
      hlsInstance = hls;
      hls.loadSource(videoUrl);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        attemptPlay();
      });
      hls.on(window.Hls.Events.ERROR, (_evt, data) => {
        if (data?.fatal) {
          destroyHls();
          if (hdUrl && hdUrl !== videoUrl) {
            video.src = hdUrl;
            attemptPlay();
          } else {
            statusEl.textContent = `视频加载失败 (${data.details || data.type})`;
            statusEl.hidden = false;
          }
        }
      });
    } else {
      video.src = videoUrl;
      attemptPlay();
    }
  }

  function togglePlay() {
    if (video.paused) {
      video.play().then(syncPlayUI).catch(syncPlayUI);
    } else {
      video.pause();
      syncPlayUI();
    }
  }

  playBtn.addEventListener("click", togglePlay);
  video.addEventListener("click", togglePlay);

  muteBtn.addEventListener("click", () => {
    video.muted = !video.muted;
    currentMuted = video.muted;
    syncMuteUI();
    notifyParent({ event: "mute_changed", muted: video.muted });
  });

  video.addEventListener("play", syncPlayUI);
  video.addEventListener("pause", syncPlayUI);
  video.addEventListener("timeupdate", () => {
    const dur = video.duration || 0;
    const cur = video.currentTime || 0;
    progressFill.style.width = `${dur > 0 ? (cur / dur) * 100 : 0}%`;
    timeLabel.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
  });

  video.addEventListener("ended", () => {
    notifyParent({ event: "ended" });
  });

  progressWrap.addEventListener("click", (e) => {
    const dur = video.duration;
    if (!dur) return;
    const rect = progressWrap.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    video.currentTime = ratio * dur;
  });

  window.addEventListener("message", (e) => {
    const msg = e.data;
    if (!msg || msg.target !== "sdb-reels-player") return;
    switch (msg.type) {
      case "LOAD_MEDIA":
        loadMedia(msg);
        break;
      case "TOGGLE_PLAY":
        togglePlay();
        break;
      case "SET_MUTED":
        currentMuted = Boolean(msg.muted);
        video.muted = currentMuted;
        syncMuteUI();
        break;
      case "SET_AUTOPLAY":
        currentAutoPlay = Boolean(msg.autoPlay);
        break;
      case "STOP":
        destroyHls();
        video.pause();
        video.removeAttribute("src");
        break;
    }
  });
})();
