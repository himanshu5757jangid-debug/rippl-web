(function () {
  "use strict";

  const TMDB_KEY = "398c2f30f753eaa419d08f798a714873";
  const STORAGE = {
    WORKER: "rippl_web_worker_url",
    ADDONS: "rippl_web_custom_addons",
    THEME: "rippl_web_theme_mode",
    IMG_PROXY: "rippl_web_img_proxy",
    WATCHLIST: "rippl_web_watchlist",
    HISTORY: "rippl_web_history"
  };

  let workerUrl = (localStorage.getItem(STORAGE.WORKER) || "").replace(/\/+$/, "");
  let customAddons = localStorage.getItem(STORAGE.ADDONS) || "";
  let themeMode = localStorage.getItem(STORAGE.THEME) || "glass";
  // Default ISP image proxy to ON when Worker is connected so Jio/Airtel users never see broken posters
  let imgProxyEnabled = localStorage.getItem(STORAGE.IMG_PROXY) !== "0";

  let watchlist = loadJson(STORAGE.WATCHLIST, []);
  let historyList = loadJson(STORAGE.HISTORY, []);

  let heroSlides = [];
  let heroIndex = 0;
  let heroTimer = null;
  let randomPool = [];
  let activeDetail = null;
  let activeSeason = 1;
  let activeEpisodes = [];

  // Player state
  let hlsInstance = null;
  let playerMedia = null;
  let playerStreams = [];
  let playerMirrors = [];
  let playerReports = [];
  let playerSubtitles = [];
  let activeStreamIdx = -1;
  let activeMirrorIdx = -1;
  let activeSubUrl = "";
  let serverFilter = "ALL";
  let hudTimer = null;
  let sleepTimerId = null;
  let sleepRemainingSec = 0;
  let aspectMode = 0;
  let dimmerLevel = 0;
  let exploreFilter = "all";
  let searchDebounce = null;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveJson(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
  }

  function showToast(msg) {
    const el = $("app-toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2500);
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    }[ch]));
  }

  function applyTheme(mode) {
    themeMode = mode === "amoled" ? "amoled" : "glass";
    localStorage.setItem(STORAGE.THEME, themeMode);
    document.body.classList.toggle("theme-amoled", themeMode === "amoled");
    document.body.classList.toggle("theme-glass", themeMode !== "amoled");
    $("btn-style-amoled").classList.toggle("active", themeMode === "amoled");
    $("btn-style-glass").classList.toggle("active", themeMode !== "amoled");
    $("visual-style-desc").textContent = themeMode === "amoled"
      ? "Clean solid Default AMOLED theme active"
      : "Light transparent glassmorphism active";
  }

  function updateWorkerStatusUI(online, label) {
    const dot = $("worker-dot");
    if (dot) dot.classList.toggle("online", !!online);
    $("worker-status-text").textContent = label || (workerUrl ? "Worker Configured" : "Backend: Not Connected");
    $("setup-banner").classList.toggle("hidden", !!online);
  }

  // ===========================================================================
  // VIEW SWITCHING & TOP CAPSULE MENU
  // ===========================================================================
  function showView(viewName) {
    $("profile-dropdown").classList.add("hidden");
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${viewName}`);
    });
    window.scrollTo({ top: 0, behavior: "instant" });
    if (viewName === "watchlist") renderWatchlist();
    if (viewName === "explore") {
      if ($("explore-grid").children.length === 0) loadExploreCategory("all");
      setTimeout(() => $("search-input").focus(), 60);
    }
  }

  $("brand-home-btn").addEventListener("click", () => showView("home"));
  $("btn-open-search").addEventListener("click", () => showView("explore"));
  $("btn-open-watchlist").addEventListener("click", () => showView("watchlist"));
  $("btn-profile-menu").addEventListener("click", (e) => {
    e.stopPropagation();
    $("profile-dropdown").classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => {
    const dd = $("profile-dropdown");
    if (!dd.classList.contains("hidden") && !dd.contains(e.target) && e.target !== $("btn-profile-menu")) {
      dd.classList.add("hidden");
    }
  });

  $("menu-home").addEventListener("click", () => showView("home"));
  $("menu-explore").addEventListener("click", () => showView("explore"));
  $("menu-watchlist").addEventListener("click", () => showView("watchlist"));
  $("menu-settings").addEventListener("click", () => showView("settings"));
  $("btn-banner-setup").addEventListener("click", () => showView("settings"));
  $("btn-explore-back").addEventListener("click", () => showView("home"));
  $("btn-watchlist-back").addEventListener("click", () => showView("home"));
  $("btn-settings-back").addEventListener("click", () => showView("home"));
  $("menu-surprise").addEventListener("click", () => {
    $("profile-dropdown").classList.add("hidden");
    if (!randomPool.length) return;
    const pick = randomPool[Math.floor(Math.random() * randomPool.length)];
    showToast(`Surprise Pick: ${pick.title}`);
    openDetail(pick);
  });

  // ===========================================================================
  // TMDB API & ARTWORK HELPERS
  // ===========================================================================
  async function tmdbFetch(path, params = {}) {
    let url;
    if (workerUrl) {
      const u = new URL(workerUrl + "/api/tmdb");
      u.searchParams.set("path", path);
      Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, String(v)));
      url = u.toString();
    } else {
      const u = new URL("https://api.themoviedb.org/3" + path);
      u.searchParams.set("api_key", TMDB_KEY);
      Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, String(v)));
      url = u.toString();
    }
    const resp = await fetch(url);
    if (!resp.ok) throw new Error("TMDB HTTP " + resp.status);
    return resp.json();
  }

  function tmdbImg(path, size = "w500") {
    if (!path) return "";
    const fullPath = `/t/p/${size}${path}`;
    if (workerUrl && imgProxyEnabled) {
      return `${workerUrl}/proxy/img?p=${encodeURIComponent(fullPath)}`;
    }
    return `https://image.tmdb.org${fullPath}`;
  }

  function normalizeTmdbItem(item, forceType) {
    const mediaType = forceType || item.media_type || (item.first_air_date ? "tv" : "movie");
    const title = item.title || item.name || "Untitled";
    const date = item.release_date || item.first_air_date || "";
    return {
      id: item.id,
      mediaType,
      title,
      year: date ? date.slice(0, 4) : "",
      rating: item.vote_average ? Number(item.vote_average).toFixed(1) : "",
      overview: item.overview || "",
      posterPath: item.poster_path || "",
      backdropPath: item.backdrop_path || ""
    };
  }

  // ===========================================================================
  // HOME SCREEN
  // ===========================================================================
  async function loadHome() {
    try {
      const [trendAll, trendMovies, hindiRes, southRes, animeTv, actionRes] = await Promise.all([
        tmdbFetch("/trending/all/week"),
        tmdbFetch("/trending/movie/week"),
        tmdbFetch("/discover/movie", { with_original_language: "hi", sort_by: "popularity.desc", "vote_count.gte": "40" }),
        tmdbFetch("/discover/movie", { with_original_language: "ta|te|ml|kn", sort_by: "popularity.desc", "vote_count.gte": "30" }),
        tmdbFetch("/discover/tv", { with_genres: "16", with_original_language: "ja", sort_by: "popularity.desc" }),
        tmdbFetch("/discover/movie", { with_genres: "28,878", sort_by: "popularity.desc" })
      ]);

      const trendingList = (trendAll.results || [])
        .filter((x) => (x.media_type === "movie" || x.media_type === "tv") && (x.backdrop_path || x.poster_path))
        .map((x) => normalizeTmdbItem(x));

      heroSlides = trendingList.slice(0, 6);
      randomPool = trendingList.concat((trendMovies.results || []).map((x) => normalizeTmdbItem(x, "movie")));
      heroIndex = 0;
      renderHero();
      startHeroAutoRotate();

      const shelvesData = [
        { title: "Trending Movies", sub: "Most watched this week", items: (trendMovies.results || []).map((x) => normalizeTmdbItem(x, "movie")) },
        { title: "Bollywood & Hindi Cinema", sub: "Popular Hindi movies", items: (hindiRes.results || []).map((x) => normalizeTmdbItem(x, "movie")) },
        { title: "South Indian Blockbusters", sub: "Tamil, Telugu, Malayalam & Kannada", items: (southRes.results || []).map((x) => normalizeTmdbItem(x, "movie")) },
        { title: "Top Anime Series", sub: "Popular Japanese animation", items: (animeTv.results || []).map((x) => normalizeTmdbItem(x, "tv")) },
        { title: "Action & Sci-Fi", sub: "High-octane picks", items: (actionRes.results || []).map((x) => normalizeTmdbItem(x, "movie")) }
      ];
      renderHomeShelves(shelvesData);
    } catch (_) {
      $("hero-title").textContent = "Connect Cloudflare Worker";
      $("hero-desc").textContent = "Your ISP (Jio/Airtel) is blocking direct TMDB requests. Click H (top right) → Backend & Repo Settings to paste your free Cloudflare Worker URL.";
      $("setup-banner").classList.remove("hidden");
    }
  }

  function renderHero() {
    if (!heroSlides.length) return;
    const item = heroSlides[heroIndex];
    const isWide = window.innerWidth >= 760;
    const heroArt = isWide
      ? (item.backdropPath ? tmdbImg(item.backdropPath, "original") : tmdbImg(item.posterPath, "original"))
      : (item.posterPath ? tmdbImg(item.posterPath, "original") : tmdbImg(item.backdropPath, "original"));

    $("hero-img").src = heroArt;
    const typeLbl = item.mediaType === "tv" ? "Series" : "Movie";
    $("hero-meta").textContent = [typeLbl, item.year, item.rating ? `★ ${item.rating}` : ""].filter(Boolean).join(" • ");
    $("hero-title").textContent = item.title;
    $("hero-desc").textContent = item.overview;

    const saved = isInWatchlist(item.id, item.mediaType);
    $("hero-watchlater-label").textContent = saved ? "Saved to Watchlist" : "Watch Later";

    const dotsEl = $("hero-dots");
    dotsEl.innerHTML = "";
    heroSlides.forEach((_, idx) => {
      const dot = document.createElement("div");
      dot.className = "hero-dot" + (idx === heroIndex ? " active" : "");
      dot.addEventListener("click", () => {
        heroIndex = idx;
        renderHero();
        startHeroAutoRotate();
      });
      dotsEl.appendChild(dot);
    });
  }

  function startHeroAutoRotate() {
    clearInterval(heroTimer);
    if (heroSlides.length <= 1) return;
    heroTimer = setInterval(() => {
      if ($("view-home").classList.contains("active") && $("detail-overlay").classList.contains("hidden") && $("player-overlay").classList.contains("hidden")) {
        heroIndex = (heroIndex + 1) % heroSlides.length;
        renderHero();
      }
    }, 6500);
  }

  function renderHomeShelves(shelvesData) {
    const wrap = $("home-shelves");
    wrap.innerHTML = "";

    if (historyList.length > 0) {
      const cwBlock = document.createElement("div");
      cwBlock.className = "shelf-block";
      cwBlock.innerHTML = `
        <div class="section-head">
          <div class="section-title-wrap">
            <span class="accent-bar"></span>
            <div><h3>Continue Watching</h3><div class="section-sub">Pick up right where you left off</div></div>
          </div>
        </div>
      `;
      const rail = document.createElement("div");
      rail.className = "poster-rail";
      historyList.slice(0, 15).forEach((entry) => {
        const card = document.createElement("div");
        card.className = "cw-card focusable";
        card.tabIndex = 0;
        const pct = entry.duration > 0 ? Math.min(100, Math.max(4, Math.round((entry.position / entry.duration) * 100))) : 5;
        const remMin = entry.duration > entry.position ? Math.max(1, Math.round((entry.duration - entry.position) / 60)) : 0;
        const epTag = entry.mediaType === "tv" ? `S${entry.season || 1} E${entry.episode || 1}` : "";
        const subText = [epTag, remMin > 0 ? `${remMin}m left` : ""].filter(Boolean).join(" • ");
        const thumb = entry.backdropPath ? tmdbImg(entry.backdropPath, "w500") : tmdbImg(entry.posterPath, "w500");

        card.innerHTML = `
          <div class="cw-box">
            <img src="${thumb}" alt="" loading="lazy" />
            <button class="cw-remove" title="Remove">×</button>
            ${subText ? `<div class="cw-sub-badge">${escapeHtml(subText)}</div>` : ""}
            <div class="cw-progress-bg"><div class="cw-progress-fill" style="width:${pct}%"></div></div>
          </div>
          <div class="poster-name">${escapeHtml(entry.title)}</div>
        `;
        card.querySelector(".cw-remove").addEventListener("click", (e) => {
          e.stopPropagation();
          historyList = historyList.filter((h) => !(h.id === entry.id && h.mediaType === entry.mediaType));
          saveJson(STORAGE.HISTORY, historyList);
          renderHomeShelves(shelvesData);
        });
        card.addEventListener("click", () => openPlayerForMedia(entry, entry.season || 1, entry.episode || 1, entry.position || 0));
        rail.appendChild(card);
      });
      cwBlock.appendChild(rail);
      wrap.appendChild(cwBlock);
    }

    shelvesData.forEach((shelf) => {
      if (!shelf.items || !shelf.items.length) return;
      const block = document.createElement("div");
      block.className = "shelf-block";
      block.innerHTML = `
        <div class="section-head">
          <div class="section-title-wrap">
            <span class="accent-bar"></span>
            <div><h3>${escapeHtml(shelf.title)}</h3><div class="section-sub">${escapeHtml(shelf.sub)}</div></div>
          </div>
        </div>
      `;
      const rail = document.createElement("div");
      rail.className = "poster-rail";
      shelf.items.slice(0, 18).forEach((item) => rail.appendChild(createPosterCard(item, false)));
      block.appendChild(rail);
      wrap.appendChild(block);
    });
  }

  function createPosterCard(item, isGrid) {
    const btn = document.createElement("button");
    btn.className = "poster-card focusable" + (isGrid ? " grid-card" : "");
    const poster = item.posterPath ? tmdbImg(item.posterPath, "w342") : (item.backdropPath ? tmdbImg(item.backdropPath, "w500") : "");
    btn.innerHTML = `
      <div class="poster-img-box">
        ${poster ? `<img src="${poster}" alt="${escapeHtml(item.title)}" loading="lazy" />` : ""}
        ${item.rating ? `<div class="poster-badge"><span class="star">★</span>${item.rating}</div>` : ""}
      </div>
      <div class="poster-name">${escapeHtml(item.title)}</div>
    `;
    btn.addEventListener("click", () => openDetail(item));
    return btn;
  }

  // ===========================================================================
  // WATCHLIST
  // ===========================================================================
  function isInWatchlist(id, mediaType) {
    return watchlist.some((x) => x.id === id && x.mediaType === mediaType);
  }

  function toggleWatchlist(item) {
    if (isInWatchlist(item.id, item.mediaType)) {
      watchlist = watchlist.filter((x) => !(x.id === item.id && x.mediaType === item.mediaType));
      saveJson(STORAGE.WATCHLIST, watchlist);
      showToast("Removed from Watchlist");
      return false;
    } else {
      watchlist.unshift(item);
      saveJson(STORAGE.WATCHLIST, watchlist);
      showToast("Saved to Watch Later");
      return true;
    }
  }

  function renderWatchlist() {
    const grid = $("watchlist-grid");
    const empty = $("watchlist-empty");
    $("watchlist-count").textContent = `${watchlist.length} saved title(s)`;
    grid.innerHTML = "";
    if (!watchlist.length) {
      empty.classList.remove("hidden");
      return;
    }
    empty.classList.add("hidden");
    watchlist.forEach((item) => grid.appendChild(createPosterCard(item, true)));
  }

  // ===========================================================================
  // EXPLORE / SEARCH
  // ===========================================================================
  async function loadExploreCategory(filter) {
    exploreFilter = filter;
    $("explore-status").textContent = "Loading...";
    try {
      let res;
      let forceType = null;
      if (filter === "movie") { res = await tmdbFetch("/movie/popular"); forceType = "movie"; }
      else if (filter === "tv") { res = await tmdbFetch("/tv/popular"); forceType = "tv"; }
      else if (filter === "hindi") { res = await tmdbFetch("/discover/movie", { with_original_language: "hi", sort_by: "popularity.desc" }); forceType = "movie"; }
      else if (filter === "south") { res = await tmdbFetch("/discover/movie", { with_original_language: "ta|te|ml|kn", sort_by: "popularity.desc" }); forceType = "movie"; }
      else if (filter === "anime") { res = await tmdbFetch("/discover/tv", { with_genres: "16", with_original_language: "ja", sort_by: "popularity.desc" }); forceType = "tv"; }
      else if (filter === "action") { res = await tmdbFetch("/discover/movie", { with_genres: "28", sort_by: "popularity.desc" }); forceType = "movie"; }
      else if (filter === "scifi") { res = await tmdbFetch("/discover/movie", { with_genres: "878", sort_by: "popularity.desc" }); forceType = "movie"; }
      else { res = await tmdbFetch("/trending/all/day"); }

      const items = (res.results || [])
        .filter((x) => (forceType || x.media_type === "movie" || x.media_type === "tv"))
        .map((x) => normalizeTmdbItem(x, forceType));
      renderExploreGrid(items, `${items.length} titles`);
    } catch (_) {
      $("explore-status").textContent = "Could not load catalog — connect Cloudflare Worker in Settings.";
    }
  }

  async function runSearch(query) {
    const clean = query.trim();
    if (!clean) { loadExploreCategory(exploreFilter); return; }
    $("explore-status").textContent = `Searching "${clean}"...`;
    try {
      const res = await tmdbFetch("/search/multi", { query: clean, include_adult: "false" });
      const items = (res.results || [])
        .filter((x) => x.media_type === "movie" || x.media_type === "tv")
        .map((x) => normalizeTmdbItem(x));
      renderExploreGrid(items, `${items.length} results for "${clean}"`);
    } catch (_) {
      $("explore-status").textContent = "Search failed.";
    }
  }

  function renderExploreGrid(items, statusText) {
    $("explore-status").textContent = statusText;
    const grid = $("explore-grid");
    grid.innerHTML = "";
    items.forEach((item) => grid.appendChild(createPosterCard(item, true)));
  }

  // ===========================================================================
  // DETAIL OVERLAY
  // ===========================================================================
  async function openDetail(baseItem) {
    activeDetail = { ...baseItem };
    $("detail-overlay").classList.remove("hidden");
    $("detail-overlay").scrollTop = 0;

    const backdrop = baseItem.backdropPath ? tmdbImg(baseItem.backdropPath, "original") : tmdbImg(baseItem.posterPath, "original");
    $("detail-backdrop").src = backdrop;
    $("detail-title").textContent = baseItem.title;
    $("detail-meta").textContent = [baseItem.mediaType === "tv" ? "Series" : "Movie", baseItem.year, baseItem.rating ? `★ ${baseItem.rating}` : ""].filter(Boolean).join(" • ");
    $("detail-overview").textContent = baseItem.overview || "Loading details...";
    $("detail-watchlater-label").textContent = isInWatchlist(baseItem.id, baseItem.mediaType) ? "Saved to Watchlist" : "Watch Later";

    $("detail-episodes-section").classList.add("hidden");
    $("detail-cast-section").classList.add("hidden");
    $("detail-recs-section").classList.add("hidden");

    const hist = historyList.find((h) => h.id === baseItem.id && h.mediaType === baseItem.mediaType);
    $("detail-play-label").textContent = hist
      ? (baseItem.mediaType === "tv" ? `Resume S${hist.season || 1} E${hist.episode || 1}` : "Resume")
      : "Play";

    try {
      const full = await tmdbFetch(`/${baseItem.mediaType}/${baseItem.id}`, {
        append_to_response: "credits,recommendations,external_ids"
      });
      activeDetail = {
        ...baseItem,
        imdbId: full.external_ids && full.external_ids.imdb_id ? full.external_ids.imdb_id : "",
        overview: full.overview || baseItem.overview,
        backdropPath: full.backdrop_path || baseItem.backdropPath,
        posterPath: full.poster_path || baseItem.posterPath,
        seasons: (full.seasons || []).filter((s) => s.season_number > 0)
      };

      const genres = (full.genres || []).slice(0, 3).map((g) => g.name).join(" • ");
      const runtime = full.runtime ? `${full.runtime}m` : (full.number_of_seasons ? `${full.number_of_seasons} Season(s)` : "");
      $("detail-meta").textContent = [genres, baseItem.year, runtime, baseItem.rating ? `★ ${baseItem.rating}` : ""].filter(Boolean).join(" • ");
      $("detail-overview").textContent = activeDetail.overview;
      if (activeDetail.backdropPath) $("detail-backdrop").src = tmdbImg(activeDetail.backdropPath, "original");

      const cast = (full.credits && full.credits.cast ? full.credits.cast : []).slice(0, 14);
      if (cast.length) {
        $("detail-cast-section").classList.remove("hidden");
        const rail = $("cast-rail");
        rail.innerHTML = "";
        cast.forEach((c) => {
          const div = document.createElement("div");
          div.className = "cast-item";
          const pic = c.profile_path ? tmdbImg(c.profile_path, "w185") : "";
          div.innerHTML = `${pic ? `<img src="${pic}" alt="" loading="lazy"/>` : `<img alt=""/>`}<div class="cast-name">${escapeHtml(c.name)}</div>`;
          rail.appendChild(div);
        });
      }

      const recs = (full.recommendations && full.recommendations.results ? full.recommendations.results : [])
        .slice(0, 14)
        .map((r) => normalizeTmdbItem(r, baseItem.mediaType));
      if (recs.length) {
        $("detail-recs-section").classList.remove("hidden");
        const rail = $("recs-rail");
        rail.innerHTML = "";
        recs.forEach((r) => rail.appendChild(createPosterCard(r, false)));
      }

      if (baseItem.mediaType === "tv" && activeDetail.seasons && activeDetail.seasons.length) {
        $("detail-episodes-section").classList.remove("hidden");
        const initSeason = hist && hist.season ? hist.season : activeDetail.seasons[0].season_number;
        renderSeasonChips(activeDetail.seasons, initSeason);
        loadSeasonEpisodes(baseItem.id, initSeason);
      }
    } catch (_) {}
  }

  function renderSeasonChips(seasons, selectedNum) {
    const row = $("season-chips");
    row.innerHTML = "";
    seasons.forEach((s) => {
      const btn = document.createElement("button");
      btn.className = "chip-pill focusable" + (s.season_number === selectedNum ? " active" : "");
      btn.textContent = `Season ${s.season_number}`;
      btn.addEventListener("click", () => {
        renderSeasonChips(seasons, s.season_number);
        loadSeasonEpisodes(activeDetail.id, s.season_number);
      });
      row.appendChild(btn);
    });
  }

  async function loadSeasonEpisodes(tvId, seasonNum) {
    activeSeason = seasonNum;
    const listEl = $("episodes-list");
    listEl.innerHTML = `<div class="status-line">Loading Season ${seasonNum} episodes...</div>`;
    try {
      const data = await tmdbFetch(`/tv/${tvId}/season/${seasonNum}`);
      activeEpisodes = data.episodes || [];
      listEl.innerHTML = "";
      activeEpisodes.forEach((ep) => {
        const btn = document.createElement("button");
        btn.className = "ep-card focusable";
        const thumb = ep.still_path ? tmdbImg(ep.still_path, "w300") : (activeDetail.backdropPath ? tmdbImg(activeDetail.backdropPath, "w300") : "");
        btn.innerHTML = `
          ${thumb ? `<img class="ep-thumb" src="${thumb}" alt="" loading="lazy"/>` : `<div class="ep-thumb"></div>`}
          <div class="ep-info">
            <div class="ep-title">E${ep.episode_number} • ${escapeHtml(ep.name || "Episode " + ep.episode_number)}</div>
            <div class="ep-desc">${escapeHtml(ep.overview || "")}</div>
          </div>
        `;
        btn.addEventListener("click", () => openPlayerForMedia(activeDetail, seasonNum, ep.episode_number, 0));
        listEl.appendChild(btn);
      });
    } catch (_) {
      listEl.innerHTML = `<div class="status-line">Failed to load episodes.</div>`;
    }
  }

  // ===========================================================================
  // CUSTOM RIPPL VIDEO PLAYER
  // ===========================================================================
  async function openPlayerForMedia(item, season, episode, resumeSec) {
    playerMedia = { ...item, season: season || 1, episode: episode || 1, resumeSec: resumeSec || 0 };
    playerStreams = [];
    playerMirrors = [];
    playerReports = [];
    playerSubtitles = [];
    activeStreamIdx = -1;
    activeMirrorIdx = -1;
    activeSubUrl = "";
    serverFilter = "ALL";

    $("player-overlay").classList.remove("hidden");
    $("player-drawer").classList.add("hidden");
    $("rippl-embed").classList.add("hidden");
    $("rippl-embed").src = "about:blank";
    $("rippl-video").classList.remove("hidden");

    const epTag = item.mediaType === "tv" ? ` • S${playerMedia.season} E${playerMedia.episode}` : "";
    $("p-title").textContent = `${item.title}${epTag}`;
    $("p-sub").textContent = "Querying 4KHDHub, VegaMovies, MoviesDrive, WebStreamr...";
    $("p-servers-btn").textContent = "Servers (...)";
    $("p-next-btn").textContent = item.mediaType === "tv" ? "Next Ep >" : "Replay >";
    showPlayerBuffering(true, "Extracting 4K/Hindi/Multi streams...");
    showPlayerHud();

    if (!workerUrl) {
      playerMirrors = buildClientFallbackMirrors(item.mediaType, item.id, playerMedia.season, playerMedia.episode);
      $("p-servers-btn").textContent = `Servers (${playerMirrors.length})`;
      showPlayerBuffering(false);
      showToast("Connect Cloudflare Worker in Settings for direct ad-free streams!");
      playBackupMirror(0);
      return;
    }

    try {
      const qs = new URLSearchParams({
        type: item.mediaType,
        tmdbId: String(item.id),
        imdbId: item.imdbId || "",
        season: String(playerMedia.season),
        episode: String(playerMedia.episode),
        title: item.title || "",
        year: item.year || ""
      });
      if (customAddons) qs.set("addons", customAddons);

      const resp = await fetch(`${workerUrl}/api/streams?${qs.toString()}`);
      const data = await resp.json();
      playerStreams = Array.isArray(data.streams) ? data.streams : [];
      playerMirrors = Array.isArray(data.mirrors) ? data.mirrors : buildClientFallbackMirrors(item.mediaType, item.id, playerMedia.season, playerMedia.episode);
      playerReports = Array.isArray(data.reports) ? data.reports : [];
      if (data.imdbId) playerMedia.imdbId = data.imdbId;

      $("p-servers-btn").textContent = `Servers (${playerStreams.length + playerMirrors.length})`;
      fetchPlayerSubtitles();

      if (playerStreams.length > 0) {
        playDirectStream(0, playerMedia.resumeSec);
      } else if (playerMirrors.length > 0) {
        showToast("No direct stream found — loading Backup Mirror");
        playBackupMirror(0);
      } else {
        showPlayerBuffering(false);
        $("p-sub").textContent = "No streams found";
      }
    } catch (_) {
      playerMirrors = buildClientFallbackMirrors(item.mediaType, item.id, playerMedia.season, playerMedia.episode);
      $("p-servers-btn").textContent = `Servers (${playerMirrors.length})`;
      showToast("Worker unreachable — using Backup Mirror");
      playBackupMirror(0);
    }
  }

  function buildClientFallbackMirrors(mediaType, tmdbId, s, e) {
    if (mediaType === "tv") {
      return [
        { name: "VidLink Pro (Backup)", url: `https://vidlink.pro/tv/${tmdbId}/${s}/${e}?primaryColor=7c5cff&autoplay=true` },
        { name: "VidSrc.cc (Backup)", url: `https://vidsrc.cc/v2/embed/tv/${tmdbId}/${s}/${e}` },
        { name: "VidFast (Backup)", url: `https://vidfast.pro/tv/${tmdbId}/${s}/${e}?autoPlay=true&theme=7c5cff` }
      ];
    }
    return [
      { name: "VidLink Pro (Backup)", url: `https://vidlink.pro/movie/${tmdbId}?primaryColor=7c5cff&autoplay=true` },
      { name: "VidSrc.cc (Backup)", url: `https://vidsrc.cc/v2/embed/movie/${tmdbId}` },
      { name: "VidFast (Backup)", url: `https://vidfast.pro/movie/${tmdbId}?autoPlay=true&theme=7c5cff` }
    ];
  }

  async function fetchPlayerSubtitles() {
    if (!workerUrl || !playerMedia) return;
    try {
      const qs = new URLSearchParams({
        type: playerMedia.mediaType,
        tmdbId: String(playerMedia.id),
        imdbId: playerMedia.imdbId || "",
        season: String(playerMedia.season),
        episode: String(playerMedia.episode)
      });
      const r = await fetch(`${workerUrl}/api/subtitles?${qs.toString()}`);
      const d = await r.json();
      playerSubtitles = Array.isArray(d.subtitles) ? d.subtitles : [];
    } catch (_) {}
  }

  function destroyHls() {
    if (hlsInstance) { try { hlsInstance.destroy(); } catch (_) {} hlsInstance = null; }
  }

  function playDirectStream(index, startSec = 0, forceProxy = false) {
    const src = playerStreams[index];
    if (!src) return;
    activeStreamIdx = index;
    activeMirrorIdx = -1;

    destroyHls();
    const video = $("rippl-video");
    const iframe = $("rippl-embed");
    iframe.classList.add("hidden");
    iframe.src = "about:blank";
    video.classList.remove("hidden");
    $("p-center-controls").classList.remove("hidden");
    $("p-bottom-bar").classList.remove("hidden");

    const streamUrl = forceProxy ? src.proxyUrl : src.playUrl;
    $("p-sub").textContent = `${src.provider} • ${src.quality} • ${src.format}`;
    $("p-quality-box").textContent = src.quality || "HD";
    showPlayerBuffering(true, `Loading ${src.quality} ${src.format}...`);

    if (src.isHls && window.Hls && window.Hls.isSupported()) {
      hlsInstance = new window.Hls({ enableWorker: true, lowLatencyMode: false, maxBufferLength: 45 });
      hlsInstance.loadSource(streamUrl);
      hlsInstance.attachMedia(video);
      hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (startSec > 2) video.currentTime = startSec;
        video.play().catch(() => {});
      });
      hlsInstance.on(window.Hls.Events.ERROR, (_, errData) => {
        if (errData && errData.fatal) {
          if (!forceProxy && streamUrl !== src.proxyUrl) playDirectStream(index, video.currentTime || startSec, true);
          else { showPlayerBuffering(false); showPlayerFeedback("Stream failed — tap Servers to switch"); }
        }
      });
    } else {
      video.src = streamUrl;
      video.onloadedmetadata = () => {
        if (startSec > 2 && isFinite(video.duration) && startSec < video.duration - 3) video.currentTime = startSec;
        video.play().catch(() => {});
      };
      video.onerror = () => {
        if (!forceProxy && streamUrl !== src.proxyUrl) playDirectStream(index, video.currentTime || startSec, true);
        else { showPlayerBuffering(false); showPlayerFeedback("Format/CORS error — try another Server"); }
      };
    }

    if (activeSubUrl) attachSubtitleTrack(activeSubUrl);
    showPlayerHud();
  }

  function playBackupMirror(index) {
    const mirror = playerMirrors[index];
    if (!mirror) return;
    activeMirrorIdx = index;
    activeStreamIdx = -1;

    destroyHls();
    const video = $("rippl-video");
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.classList.add("hidden");

    const iframe = $("rippl-embed");
    iframe.classList.remove("hidden");
    iframe.src = mirror.url;

    $("p-center-controls").classList.add("hidden");
    $("p-bottom-bar").classList.add("hidden");
    $("p-sub").textContent = `${mirror.name} • Web Mirror`;
    showPlayerBuffering(false);
    showPlayerHud(true);
  }

  function attachSubtitleTrack(vttUrl) {
    activeSubUrl = vttUrl || "";
    const video = $("rippl-video");
    while (video.firstChild) video.removeChild(video.firstChild);
    if (!vttUrl) return;
    const track = document.createElement("track");
    track.kind = "subtitles";
    track.label = "Subtitles";
    track.srclang = "en";
    track.src = vttUrl;
    track.default = true;
    video.appendChild(track);
    setTimeout(() => {
      if (video.textTracks && video.textTracks.length > 0) video.textTracks[0].mode = "showing";
    }, 200);
  }

  function closePlayer() {
    saveWatchProgress();
    destroyHls();
    const video = $("rippl-video");
    video.pause();
    video.removeAttribute("src");
    video.load();
    $("rippl-embed").src = "about:blank";
    $("player-overlay").classList.add("hidden");
    $("player-drawer").classList.add("hidden");
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }

  function saveWatchProgress() {
    if (!playerMedia || activeStreamIdx < 0) return;
    const video = $("rippl-video");
    const pos = Math.floor(video.currentTime || 0);
    const dur = isFinite(video.duration) ? Math.floor(video.duration) : 0;
    if (pos < 8) return;
    const entry = {
      id: playerMedia.id,
      mediaType: playerMedia.mediaType,
      title: playerMedia.title,
      year: playerMedia.year || "",
      rating: playerMedia.rating || "",
      overview: playerMedia.overview || "",
      posterPath: playerMedia.posterPath || "",
      backdropPath: playerMedia.backdropPath || "",
      imdbId: playerMedia.imdbId || "",
      season: playerMedia.season || 1,
      episode: playerMedia.episode || 1,
      position: pos,
      duration: dur,
      updatedAt: Date.now()
    };
    historyList = [entry, ...historyList.filter((h) => !(h.id === entry.id && h.mediaType === entry.mediaType))].slice(0, 24);
    saveJson(STORAGE.HISTORY, historyList);
  }

  function showPlayerBuffering(show, text) {
    $("player-buffering").classList.toggle("hidden", !show);
    if (text) $("player-buffering-text").textContent = text;
  }

  function showPlayerFeedback(text) {
    const el = $("player-feedback-pill");
    el.textContent = text;
    el.classList.remove("hidden");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add("hidden"), 1100);
  }

  function showPlayerHud(keepOpen = false) {
    const hud = $("player-hud");
    hud.classList.remove("hud-hidden");
    clearTimeout(hudTimer);
    if (!keepOpen && activeMirrorIdx < 0 && !$("rippl-video").paused && $("player-drawer").classList.contains("hidden")) {
      hudTimer = setTimeout(() => hud.classList.add("hud-hidden"), 4200);
    }
  }

  function openDrawer(type) {
    const drawer = $("player-drawer");
    const titleEl = $("drawer-title");
    const body = $("drawer-body");
    body.innerHTML = "";
    drawer.classList.remove("hidden");
    showPlayerHud(true);

    if (type === "servers") {
      titleEl.textContent = "Servers & Quality";
      const chipsWrap = document.createElement("div");
      chipsWrap.className = "chips-row";
      [
        ["ALL", `All (${playerStreams.length})`],
        ["HINDI", "Hindi"],
        ["ENGLISH", "English"],
        ["MULTI", "Multi"],
        ["4K", "4K"]
      ].forEach(([tag, lbl]) => {
        const c = document.createElement("button");
        c.className = "chip-pill focusable" + (serverFilter === tag ? " active" : "");
        c.textContent = lbl;
        c.addEventListener("click", () => { serverFilter = tag; openDrawer("servers"); });
        chipsWrap.appendChild(c);
      });
      body.appendChild(chipsWrap);

      const filtered = playerStreams
        .map((s, idx) => ({ s, idx }))
        .filter(({ s }) => serverFilter === "ALL" || (s.tags || []).includes(serverFilter));

      const hdr1 = document.createElement("div");
      hdr1.className = "drawer-sec-label";
      hdr1.textContent = `DIRECT STREAMS (${filtered.length}/${playerStreams.length})`;
      body.appendChild(hdr1);

      if (!filtered.length) {
        const msg = document.createElement("div");
        msg.className = "card-sub";
        msg.textContent = workerUrl
          ? "No direct streams match this filter. Try Backup Mirrors below."
          : "Connect your free Cloudflare Worker URL in Settings for direct streams.";
        body.appendChild(msg);
      } else {
        filtered.forEach(({ s, idx }) => {
          const card = document.createElement("button");
          card.className = "drawer-card focusable" + (idx === activeStreamIdx ? " active" : "");
          card.innerHTML = `
            <div>
              <div class="drawer-card-title">${escapeHtml(s.name)}</div>
              <div class="drawer-card-sub">${escapeHtml(s.quality)} • ${escapeHtml(s.format)}</div>
            </div>
            ${idx === activeStreamIdx ? `<span style="color:#9378FF;font-weight:900">✓</span>` : ""}
          `;
          card.addEventListener("click", () => {
            playDirectStream(idx, $("rippl-video").currentTime || 0);
            drawer.classList.add("hidden");
          });
          body.appendChild(card);
        });
      }

      if (playerMirrors.length) {
        const hdr2 = document.createElement("div");
        hdr2.className = "drawer-sec-label";
        hdr2.textContent = `BACKUP WEB MIRRORS (${playerMirrors.length})`;
        body.appendChild(hdr2);
        playerMirrors.forEach((m, idx) => {
          const card = document.createElement("button");
          card.className = "drawer-card focusable" + (idx === activeMirrorIdx ? " active" : "");
          card.innerHTML = `
            <div>
              <div class="drawer-card-title">${escapeHtml(m.name)}</div>
              <div class="drawer-card-sub muted">Embedded fallback player</div>
            </div>
            ${idx === activeMirrorIdx ? `<span style="color:#9378FF;font-weight:900">✓</span>` : ""}
          `;
          card.addEventListener("click", () => { playBackupMirror(idx); drawer.classList.add("hidden"); });
          body.appendChild(card);
        });
      }

      if (playerReports.length) {
        const hdr3 = document.createElement("div");
        hdr3.className = "drawer-sec-label";
        hdr3.textContent = "PROVIDER STATUS";
        body.appendChild(hdr3);
        playerReports.forEach((rep) => {
          const row = document.createElement("div");
          row.className = "repo-row";
          row.innerHTML = `<span class="repo-name">${escapeHtml(rep.provider)}</span><span class="repo-tag ${rep.count > 0 ? "ok" : ""}">${rep.count > 0 ? `${rep.count} links` : escapeHtml(rep.status)}</span>`;
          body.appendChild(row);
        });
      }
    } else if (type === "subtitles") {
      titleEl.textContent = "Subtitles & Captions";
      const offBtn = document.createElement("button");
      offBtn.className = "drawer-card focusable" + (!activeSubUrl ? " active" : "");
      offBtn.innerHTML = `<div class="drawer-card-title">Off (No Subtitles)</div>`;
      offBtn.addEventListener("click", () => { attachSubtitleTrack(""); drawer.classList.add("hidden"); showPlayerFeedback("Subtitles OFF"); });
      body.appendChild(offBtn);
      playerSubtitles.forEach((sub) => {
        const card = document.createElement("button");
        card.className = "drawer-card focusable" + (sub.url === activeSubUrl ? " active" : "");
        card.innerHTML = `<div class="drawer-card-title">${escapeHtml(sub.label)}</div>`;
        card.addEventListener("click", () => { attachSubtitleTrack(sub.url); drawer.classList.add("hidden"); showPlayerFeedback("Subtitle loaded"); });
        body.appendChild(card);
      });
    } else if (type === "speed") {
      titleEl.textContent = "Playback Speed";
      [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0].forEach((spd) => {
        const cur = $("rippl-video").playbackRate || 1;
        const card = document.createElement("button");
        card.className = "drawer-card focusable" + (Math.abs(cur - spd) < 0.05 ? " active" : "");
        card.innerHTML = `<div class="drawer-card-title">${spd}x ${spd === 1 ? "(Normal)" : ""}</div>`;
        card.addEventListener("click", () => { $("rippl-video").playbackRate = spd; $("p-speed-btn").textContent = `${spd}x`; drawer.classList.add("hidden"); });
        body.appendChild(card);
      });
    } else if (type === "sleep") {
      titleEl.textContent = "Sleep Timer";
      [[0, "Off"], [15, "15 Minutes"], [30, "30 Minutes"], [45, "45 Minutes"], [60, "60 Minutes"]].forEach(([mins, lbl]) => {
        const card = document.createElement("button");
        card.className = "drawer-card focusable";
        card.innerHTML = `<div class="drawer-card-title">${lbl}</div>`;
        card.addEventListener("click", () => {
          clearInterval(sleepTimerId);
          sleepRemainingSec = mins * 60;
          if (mins === 0) { $("p-sleep-btn").textContent = "Sleep"; showPlayerFeedback("Sleep Timer OFF"); }
          else {
            $("p-sleep-btn").textContent = `${mins}m`;
            showPlayerFeedback(`Sleep Timer: ${mins}m`);
            sleepTimerId = setInterval(() => {
              sleepRemainingSec--;
              if (sleepRemainingSec <= 0) {
                clearInterval(sleepTimerId);
                $("rippl-video").pause();
                $("p-sleep-btn").textContent = "Sleep";
                showToast("Sleep Timer ended — paused");
              } else {
                $("p-sleep-btn").textContent = `${Math.ceil(sleepRemainingSec / 60)}m`;
              }
            }, 1000);
          }
          drawer.classList.add("hidden");
        });
        body.appendChild(card);
      });
    } else if (type === "dimmer") {
      titleEl.textContent = "AMOLED Night Dimmer";
      [[0, "Off (0%)"], [0.25, "Light Dim (25%)"], [0.5, "Night Dim (50%)"], [0.7, "Deep Dark (70%)"]].forEach(([lvl, lbl]) => {
        const card = document.createElement("button");
        card.className = "drawer-card focusable" + (Math.abs(dimmerLevel - lvl) < 0.05 ? " active" : "");
        card.innerHTML = `<div class="drawer-card-title">${lbl}</div>`;
        card.addEventListener("click", () => {
          dimmerLevel = lvl;
          $("night-dimmer-layer").style.opacity = String(lvl);
          $("p-dimmer-btn").textContent = lvl > 0 ? `Dim ${Math.round(lvl * 100)}%` : "Dimmer";
          drawer.classList.add("hidden");
        });
        body.appendChild(card);
      });
    }
  }

  function fmtTime(sec) {
    if (!sec || !isFinite(sec) || sec < 0) return "00:00";
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(rem).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  // Hero & Detail buttons
  $("hero-play-btn").addEventListener("click", () => { if (heroSlides[heroIndex]) openDetail(heroSlides[heroIndex]); });
  $("hero-watchlater-btn").addEventListener("click", () => {
    const item = heroSlides[heroIndex];
    if (!item) return;
    const saved = toggleWatchlist(item);
    $("hero-watchlater-label").textContent = saved ? "Saved to Watchlist" : "Watch Later";
  });

  $("search-input").addEventListener("input", (e) => {
    const val = e.target.value;
    $("search-clear").classList.toggle("hidden", !val);
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => runSearch(val), 400);
  });
  $("search-clear").addEventListener("click", () => {
    $("search-input").value = "";
    $("search-clear").classList.add("hidden");
    loadExploreCategory(exploreFilter);
  });
  document.querySelectorAll("#explore-chips .chip-pill").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.querySelectorAll("#explore-chips .chip-pill").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      $("search-input").value = "";
      $("search-clear").classList.add("hidden");
      loadExploreCategory(chip.getAttribute("data-filter"));
    });
  });

  $("detail-back-btn").addEventListener("click", () => $("detail-overlay").classList.add("hidden"));
  $("detail-watchlater-btn").addEventListener("click", () => {
    if (!activeDetail) return;
    const saved = toggleWatchlist(activeDetail);
    $("detail-watchlater-label").textContent = saved ? "Saved to Watchlist" : "Watch Later";
  });
  $("detail-play-btn").addEventListener("click", () => {
    if (!activeDetail) return;
    const hist = historyList.find((h) => h.id === activeDetail.id && h.mediaType === activeDetail.mediaType);
    openPlayerForMedia(activeDetail, hist ? (hist.season || 1) : 1, hist ? (hist.episode || 1) : 1, hist ? (hist.position || 0) : 0);
  });

  // Player DOM events
  const video = $("rippl-video");
  video.addEventListener("waiting", () => showPlayerBuffering(true, "Buffering..."));
  video.addEventListener("playing", () => {
    showPlayerBuffering(false);
    $("p-play-icon").innerHTML = `<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>`;
    showPlayerHud();
  });
  video.addEventListener("pause", () => {
    $("p-play-icon").innerHTML = `<polygon points="7,5 19,12 7,19"/>`;
    saveWatchProgress();
    showPlayerHud(true);
  });
  video.addEventListener("timeupdate", () => {
    const cur = video.currentTime || 0;
    const dur = isFinite(video.duration) ? video.duration : 0;
    $("p-time-cur").textContent = fmtTime(cur);
    $("p-time-dur").textContent = fmtTime(dur);
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    $("p-seek-fill").style.width = `${pct}%`;
    $("p-seek-thumb").style.left = `${pct}%`;
  });

  $("p-back").addEventListener("click", closePlayer);
  $("p-play").addEventListener("click", () => { video.paused ? video.play() : video.pause(); });
  $("p-rew").addEventListener("click", () => { video.currentTime = Math.max(0, (video.currentTime || 0) - 10); showPlayerFeedback("-10s"); });
  $("p-fwd").addEventListener("click", () => { video.currentTime = (video.currentTime || 0) + 10; showPlayerFeedback("+10s"); });
  $("p-opskip-btn").addEventListener("click", () => { video.currentTime = (video.currentTime || 0) + 85; showPlayerFeedback("+85s OP"); });
  $("p-servers-btn").addEventListener("click", () => openDrawer("servers"));
  $("p-quality-box").addEventListener("click", () => openDrawer("servers"));
  $("p-subs-btn").addEventListener("click", () => openDrawer("subtitles"));
  $("p-speed-btn").addEventListener("click", () => openDrawer("speed"));
  $("p-sleep-btn").addEventListener("click", () => openDrawer("sleep"));
  $("p-dimmer-btn").addEventListener("click", () => openDrawer("dimmer"));
  $("drawer-close").addEventListener("click", () => { $("player-drawer").classList.add("hidden"); showPlayerHud(); });

  $("p-aspect-btn").addEventListener("click", () => {
    aspectMode = (aspectMode + 1) % 3;
    video.classList.remove("aspect-cover", "aspect-fill");
    if (aspectMode === 1) { video.classList.add("aspect-cover"); $("p-aspect-btn").textContent = "Zoom"; }
    else if (aspectMode === 2) { video.classList.add("aspect-fill"); $("p-aspect-btn").textContent = "Stretch"; }
    else { $("p-aspect-btn").textContent = "Fit"; }
  });
  $("p-fullscreen-btn").addEventListener("click", () => {
    const target = $("player-overlay");
    if (!document.fullscreenElement) target.requestFullscreen && target.requestFullscreen().catch(() => {});
    else document.exitFullscreen && document.exitFullscreen().catch(() => {});
  });
  $("p-cast-btn").addEventListener("click", () => {
    if (video.remote && video.remote.prompt) video.remote.prompt().catch(() => showToast("Use browser menu → Cast to send to TV"));
    else showToast("Use Chrome Menu → Cast to send this tab to TV");
  });
  $("p-next-btn").addEventListener("click", () => {
    if (playerMedia && playerMedia.mediaType === "tv") openPlayerForMedia(playerMedia, playerMedia.season, (playerMedia.episode || 1) + 1, 0);
    else { video.currentTime = 0; video.play().catch(() => {}); }
  });
  $("p-seek-track").addEventListener("click", (e) => {
    if (!isFinite(video.duration) || video.duration <= 0) return;
    const rect = $("p-seek-track").getBoundingClientRect();
    video.currentTime = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * video.duration;
  });
  $("player-overlay").addEventListener("mousemove", () => showPlayerHud());
  video.addEventListener("click", () => {
    if (!$("player-drawer").classList.contains("hidden")) $("player-drawer").classList.add("hidden");
    else {
      const hud = $("player-hud");
      if (hud.classList.contains("hud-hidden")) showPlayerHud();
      else hud.classList.add("hud-hidden");
    }
  });

  // Settings events
  $("btn-style-amoled").addEventListener("click", () => applyTheme("amoled"));
  $("btn-style-glass").addEventListener("click", () => applyTheme("glass"));

  async function testWorkerConnection(urlToTest, showMsg = true) {
    const resEl = $("worker-test-result");
    if (!urlToTest) {
      updateWorkerStatusUI(false, "Backend: Not Connected");
      if (showMsg) { resEl.textContent = "No Worker URL set."; resEl.className = "test-result"; }
      return false;
    }
    if (showMsg) { resEl.textContent = "Testing Worker..."; resEl.className = "test-result"; }
    try {
      const t0 = performance.now();
      const r = await fetch(urlToTest + "/api/health");
      const j = await r.json();
      if (j && j.ok && j.app === "RipplWebWorker") {
        const ms = Math.round(performance.now() - t0);
        updateWorkerStatusUI(true, `Edge Connected (${j.region || "OK"}) • v${j.version || "2.0"}`);
        if (showMsg) {
          resEl.textContent = `Connected (${j.region || "EDGE"}) in ${ms}ms • ${j.domainsLoaded || 0} live domains loaded!`;
          resEl.className = "test-result ok";
        }
        return true;
      }
      throw new Error("Invalid response");
    } catch (_) {
      updateWorkerStatusUI(false, "Worker Offline");
      if (showMsg) {
        resEl.textContent = "Could not reach Worker URL. Check that it starts with https:// and is deployed.";
        resEl.className = "test-result err";
      }
      return false;
    }
  }

  $("btn-save-worker").addEventListener("click", async () => {
    workerUrl = $("input-worker-url").value.trim().replace(/\/+$/, "");
    localStorage.setItem(STORAGE.WORKER, workerUrl);
    const ok = await testWorkerConnection(workerUrl, true);
    if (ok) { showToast("Rippl Worker v2 Connected!"); loadHome(); }
  });
  $("btn-clear-worker").addEventListener("click", () => {
    workerUrl = "";
    $("input-worker-url").value = "";
    localStorage.removeItem(STORAGE.WORKER);
    testWorkerConnection("", true);
    showToast("Worker URL cleared");
  });
  $("btn-save-addons").addEventListener("click", () => {
    customAddons = $("input-custom-addons").value.trim();
    localStorage.setItem(STORAGE.ADDONS, customAddons);
    showToast("Extra HTTP addons saved");
  });

  function syncImgProxyBtn() {
    const b = $("btn-toggle-img-proxy");
    b.textContent = imgProxyEnabled ? "ON" : "OFF";
    b.classList.toggle("on", imgProxyEnabled);
  }
  $("btn-toggle-img-proxy").addEventListener("click", () => {
    imgProxyEnabled = !imgProxyEnabled;
    localStorage.setItem(STORAGE.IMG_PROXY, imgProxyEnabled ? "1" : "0");
    syncImgProxyBtn();
    loadHome();
  });
  $("btn-clear-history").addEventListener("click", () => {
    historyList = [];
    saveJson(STORAGE.HISTORY, []);
    showToast("Continue Watching cleared");
    loadHome();
  });
  $("btn-clear-watchlist").addEventListener("click", () => {
    watchlist = [];
    saveJson(STORAGE.WATCHLIST, []);
    renderWatchlist();
    showToast("Watchlist cleared");
  });

  // Keyboard & LG webOS Remote Media Keys
  document.addEventListener("keydown", (e) => {
    const playerOpen = !$("player-overlay").classList.contains("hidden");
    const detailOpen = !$("detail-overlay").classList.contains("hidden");
    if (playerOpen) {
      if (e.key === "Escape" || e.keyCode === 461) {
        if (!$("player-drawer").classList.contains("hidden")) $("player-drawer").classList.add("hidden");
        else closePlayer();
        e.preventDefault();
        return;
      }
      if (activeMirrorIdx < 0) {
        if (e.key === " " || e.key === "k") { video.paused ? video.play() : video.pause(); e.preventDefault(); }
        else if (e.keyCode === 415) { video.play(); e.preventDefault(); }
        else if (e.keyCode === 19) { video.pause(); e.preventDefault(); }
        else if (e.key === "ArrowLeft" || e.keyCode === 412) { video.currentTime = Math.max(0, (video.currentTime || 0) - 10); showPlayerFeedback("-10s"); e.preventDefault(); }
        else if (e.key === "ArrowRight" || e.keyCode === 417) { video.currentTime = (video.currentTime || 0) + 10; showPlayerFeedback("+10s"); e.preventDefault(); }
        else if (e.key === "f" || e.key === "F") { $("p-fullscreen-btn").click(); e.preventDefault(); }
        else if (e.key === "m" || e.key === "M") { video.muted = !video.muted; showPlayerFeedback(video.muted ? "Muted" : "Unmuted"); e.preventDefault(); }
      }
    } else if (detailOpen && (e.key === "Escape" || e.keyCode === 461)) {
      $("detail-overlay").classList.add("hidden");
      e.preventDefault();
    }
  });

  // Boot
  applyTheme(themeMode);
  $("input-worker-url").value = workerUrl;
  $("input-custom-addons").value = customAddons;
  syncImgProxyBtn();
  if (workerUrl) testWorkerConnection(workerUrl, false);
  else updateWorkerStatusUI(false, "Backend: Not Connected");
  loadHome();
})();
