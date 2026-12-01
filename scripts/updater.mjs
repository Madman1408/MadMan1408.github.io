import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('data');
const SETTINGS_PATH = path.join(DATA_DIR, 'site-settings.json');
const GAMES_PATH = path.join(DATA_DIR, 'RequestedGames.json');
const MOVIES_PATH = path.join(DATA_DIR, 'RequestedMovies.json');
const WISHLIST_PATH = path.join(DATA_DIR, 'Wishlist.json');
const LIBRARY_PATH = path.join(DATA_DIR, 'SteamLibrary.json');

const TMDB_API_KEY = (process.env.TMDB_API_KEY || '').trim();
const STEAM_API_KEY = (process.env.STEAM_WEB_API_KEY || '').trim();
const MODE = (process.argv[2] || process.env.UPDATE_MODE || 'daily').trim().toLowerCase();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const REGIONS = [
  { code: 'AZ', currency: 'USD', format: (v) => `$${v.toFixed(2).replace('.', ',')}` },
  { code: 'RU', currency: 'RUB', format: (v) => `${formatIntRu(v)} ₽` },
  { code: 'UA', currency: 'UAH', format: (v) => `${formatIntRu(v)} ₴` },
  { code: 'KZ', currency: 'KZT', format: (v) => `${formatIntRu(v)} ₸` }
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function formatIntRu(val) {
  return Math.round(val).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function formatDateTime(tz, date = new Date(), withTime = true) {
  try {
    const opts = {
      timeZone: tz || 'UTC',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      ...(withTime ? { hour: '2-digit', minute: '2-digit', hour12: false } : {})
    };
    const parts = new Intl.DateTimeFormat('ru-RU', opts).formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t)?.value || '00';
    return withTime
      ? `${get('day')}.${get('month')}.${get('year')} ${get('hour')}:${get('minute')}`
      : `${get('day')}.${get('month')}.${get('year')}`;
  } catch {
    const iso = date.toISOString();
    const [y, m, d] = iso.slice(0, 10).split('-');
    return withTime ? `${d}.${m}.${y} ${iso.slice(11, 16)}` : `${d}.${m}.${y}`;
  }
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return structuredClone(fallback);
  }
}

async function writeJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

async function fetchJson(url, retries = 2, timeoutMs = 20000) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: ctrl.signal
      });
      clearTimeout(timer);
      if (res.status === 429 || res.status >= 500) {
        if (attempt < retries) {
          await sleep(2500 * (attempt + 1));
          continue;
        }
        return null;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      clearTimeout(timer);
      if (attempt < retries) await sleep(2000 * (attempt + 1));
    }
  }
  return null;
}

async function isValidImageUrl(url) {
  if (!url) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': UA },
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!res.ok) return false;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    return ct.startsWith('image/');
  } catch {
    clearTimeout(timer);
    return false;
  }
}

function decodeHtml(str) {
  return String(str || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ============================================================================
// STEAM: ПАКЕТНОЕ ПОЛУЧЕНИЕ АССЕТОВ, ПОСТЕРОВ И ЦЕН (IStoreBrowseService)
// ============================================================================
async function fetchStoreBrowseBatch(appIds, region = 'UA', extraDataReq = {}) {
  const result = new Map();
  const uniqueIds = [...new Set(appIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0))];

  for (const batch of chunkArray(uniqueIds, 25)) {
    const payload = {
      ids: batch.map((appid) => ({ appid })),
      context: { language: 'russian', country_code: region },
      data_request: { include_assets: true, ...extraDataReq }
    };
    const url = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=' + encodeURIComponent(JSON.stringify(payload));
    const json = await fetchJson(url);
    const items = json?.response?.store_items || [];
    for (const item of items) {
      if (item?.appid) result.set(String(item.appid), item);
    }
    if (uniqueIds.length > 25) await sleep(450);
  }
  return result;
}

async function resolvePosterAndBackdrop(appId, storeItem, appDetailsData = null) {
  const verticalPrimary = [];
  const verticalFallback = [];
  const horizontal = [];
  const backdrops = [];

  const addUnique = (list, u) => {
    if (u && !list.includes(u)) list.push(u);
  };

  const assetBlocks = [storeItem?.assets, storeItem?.assets_without_overrides].filter(Boolean);
  for (const assets of assetBlocks) {
    const fmt = assets.asset_url_format || `steam/apps/${appId}/\${FILENAME}`;
    const addKey = (list, key) => {
      const file = assets[key];
      if (!file || typeof file !== 'string') return;
      if (/^https?:\/\//i.test(file)) {
        addUnique(list, file);
        return;
      }
      const rel = fmt.replace('${FILENAME}', file.replace(/^\/+/, '')).replace(/^\/+/, '');
      addUnique(list, `https://shared.akamai.steamstatic.com/store_item_assets/${rel}`);
      addUnique(list, `https://shared.fastly.steamstatic.com/store_item_assets/${rel}`);
    };

    addKey(verticalPrimary, 'library_capsule_2x');
    addKey(verticalPrimary, 'library_capsule');
    addKey(verticalFallback, 'hero_capsule_2x');
    addKey(verticalFallback, 'hero_capsule');
    addKey(horizontal, 'main_capsule_2x');
    addKey(horizontal, 'main_capsule');
    addKey(horizontal, 'header_2x');
    addKey(horizontal, 'header');
    addKey(horizontal, 'small_capsule_2x');
    addKey(horizontal, 'small_capsule');
    addKey(backdrops, 'library_hero_2x');
    addKey(backdrops, 'library_hero');
    addKey(backdrops, 'raw_page_background');
    addKey(backdrops, 'page_background');
  }

  addUnique(verticalPrimary, `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900_2x.jpg`);
  addUnique(verticalPrimary, `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900_2x.jpg`);
  addUnique(verticalPrimary, `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/library_600x900_2x.jpg`);

  if (appDetailsData?.header_image) addUnique(horizontal, appDetailsData.header_image);
  if (appDetailsData?.capsule_image) addUnique(horizontal, appDetailsData.capsule_image);

  let poster = '';
  for (const url of [...verticalPrimary, ...verticalFallback, ...horizontal]) {
    if (await isValidImageUrl(url)) {
      poster = url;
      break;
    }
  }

  let backdrop = appDetailsData?.background_raw || appDetailsData?.background || '';
  if (!backdrop || !(await isValidImageUrl(backdrop))) {
    backdrop = '';
    for (const url of backdrops) {
      if (await isValidImageUrl(url)) {
        backdrop = url;
        break;
      }
    }
  }

  return { poster, backdrop };
}

const ratesCache = new Map();
async function getExchangeRates(baseCurrency) {
  if (ratesCache.has(baseCurrency)) return ratesCache.get(baseCurrency);
  const json = await fetchJson(`https://open.er-api.com/v6/latest/${baseCurrency}`);
  const rates = json?.result === 'success' ? json.rates : null;
  ratesCache.set(baseCurrency, rates);
  return rates;
}

async function fetchSmartPricesBatch(appIds) {
  const uniqueIds = [...new Set(appIds.map(String).filter((s) => /^\d+$/.test(s)))];
  const byRegion = {};

  for (const reg of REGIONS) {
    byRegion[reg.code] = await fetchStoreBrowseBatch(uniqueIds, reg.code, { include_basic_info: true });
    await sleep(300);
  }

  const priceMap = new Map();

  for (const appId of uniqueIds) {
    const realFinal = {};
    const realInitial = {};
    const realDisc = {};
    let isFree = false;

    for (const reg of REGIONS) {
      const item = byRegion[reg.code].get(appId);
      if (!item) continue;
      if (item.is_free === true) {
        isFree = true;
        break;
      }
      const opt = item.best_purchase_option;
      if (opt && opt.final_price_in_cents != null) {
        const fin = Number(opt.final_price_in_cents) / 100;
        const orig = opt.original_price_in_cents != null ? Number(opt.original_price_in_cents) / 100 : fin;
        const disc = Number(opt.discount_pct || 0);
        if (fin === 0 && orig === 0) {
          isFree = true;
          break;
        }
        if (Number.isFinite(fin) && fin > 0) {
          realFinal[reg.code] = fin;
          realInitial[reg.code] = Number.isFinite(orig) && orig > 0 ? orig : fin;
          realDisc[reg.code] = Number.isFinite(disc) ? disc : 0;
        }
      }
    }

    if (isFree) {
      priceMap.set(appId, { price: 'Бесплатно', originalPrice: '', discountPercent: 0, isFree: 'true' });
      continue;
    }

    const availReg = REGIONS.find((r) => realFinal[r.code] != null);
    if (!availReg) {
      priceMap.set(appId, { price: 'Неизвестно', originalPrice: '', discountPercent: 0, isFree: 'false' });
      continue;
    }

    const allDiscs = Object.values(realDisc);
    const discountPercent = realDisc[availReg.code] > 0 ? realDisc[availReg.code] : Math.max(0, ...allDiscs);
    const baseFinal = realFinal[availReg.code];
    const baseInitial = realInitial[availReg.code] ?? baseFinal;

    const needsRates = REGIONS.some((r) => realFinal[r.code] == null);
    const rates = needsRates ? await getExchangeRates(availReg.currency) : null;

    const priceTokens = [];
    const origTokens = [];

    for (const reg of REGIONS) {
      if (realFinal[reg.code] != null) {
        priceTokens.push(reg.format(realFinal[reg.code]));
        if (discountPercent > 0) origTokens.push(reg.format(realInitial[reg.code] ?? realFinal[reg.code]));
      } else if (rates && rates[reg.currency]) {
        const rate = Number(rates[reg.currency]);
        priceTokens.push('~' + reg.format(baseFinal * rate));
        if (discountPercent > 0) origTokens.push('~' + reg.format(baseInitial * rate));
      } else {
        priceTokens.push('N/A');
        if (discountPercent > 0) origTokens.push('N/A');
      }
    }

    priceMap.set(appId, {
      price: priceTokens.join(' / '),
      originalPrice: discountPercent > 0 ? origTokens.join(' / ') : '',
      discountPercent,
      isFree: 'false'
    });
  }

  return { priceMap, primaryBrowse: byRegion['UA'] || byRegion['AZ'] || new Map() };
}

async function fetchSteamAppDetailsFull(appId, region, maxScreenshots, storeItem, priceInfo, todayStr) {
  const json = await fetchJson(`https://store.steampowered.com/api/appdetails?appids=${appId}&l=russian&cc=${region}`);
  const entry = json?.[String(appId)];
  if (!entry?.success || !entry?.data) return null;
  const d = entry.data;

  const extId = String(d.steam_appid || appId);
  let year = '????';
  const ym = String(d.release_date?.date || '').match(/\b(19|20)\d{2}\b/);
  if (ym) year = ym[0];

  const { poster, backdrop } = await resolvePosterAndBackdrop(extId, storeItem, d);

  const devs = Array.isArray(d.developers) ? d.developers : [];
  const pubs = Array.isArray(d.publishers) ? d.publishers : [];
  let studios = 'Нет данных';
  if (devs.length && pubs.length) studios = `${devs.join(', ')} (Изд: ${pubs.join(', ')})`;
  else if (devs.length) studios = devs.join(', ');
  else if (pubs.length) studios = pubs.join(', ');

  const genres = (d.genres || []).map((g) => g.description).filter(Boolean).join(', ') || 'Без жанра';
  const platforms = [];
  if (d.platforms?.windows) platforms.push('Windows');
  if (d.platforms?.mac) platforms.push('Mac');
  if (d.platforms?.linux) platforms.push('Linux');

  const screenshots = (d.screenshots || []).slice(0, maxScreenshots).map((s) => s.path_full).filter(Boolean);
  const trailers = (d.movies || []).map((m) => m.hls_h264).filter(Boolean);

  return {
    id: Number(extId) || Number(appId),
    title: d.name || '',
    year,
    type: 'Игра',
    platforms: platforms.length ? platforms.join(', ') : 'PC',
    genres,
    studios,
    overview: decodeHtml(d.short_description) || 'Описание отсутствует.',
    poster,
    backdrop,
    steamAppId: extId,
    price: d.is_free ? 'Бесплатно' : (priceInfo?.price || 'Неизвестно'),
    originalPrice: d.is_free ? '' : (priceInfo?.originalPrice || ''),
    discountPercent: d.is_free ? 0 : (priceInfo?.discountPercent || 0),
    datePriceUpdated: todayStr,
    isFree: d.is_free ? 'true' : (priceInfo?.isFree || 'false'),
    metacriticScore: d.metacritic?.score != null ? String(d.metacritic.score) : 'Нет оценок',
    metacriticUrl: d.metacritic?.url || '',
    website: d.website || '',
    dlcCount: Array.isArray(d.dlc) ? String(d.dlc.length) : '0',
    screenshots,
    trailers
  };
}

function applySteamFieldsSafe(target, fresh) {
  const apiFields = [
    'id', 'title', 'year', 'type', 'platforms', 'genres', 'studios', 'overview',
    'poster', 'backdrop', 'steamAppId', 'price', 'originalPrice', 'discountPercent',
    'datePriceUpdated', 'isFree', 'metacriticScore', 'metacriticUrl', 'website',
    'dlcCount', 'screenshots', 'trailers'
  ];
  for (const key of apiFields) {
    if (fresh[key] === undefined || fresh[key] === null) continue;
    if (key === 'poster' && (!fresh.poster || fresh.poster.includes('via.placeholder.com'))) continue;
    if (key === 'title' && !fresh.title) continue;
    target[key] = fresh[key];
  }
  delete target.detailedDesc;
}

// ============================================================================
// STEAM: ВЛАДЕНИЕ ИГРАМИ, ПРОГРЕСС И АЧИВКИ
// ============================================================================
async function fetchOwnedGamesMap(steam64Id) {
  if (!STEAM_API_KEY || !steam64Id) return null;
  const url = `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=${encodeURIComponent(STEAM_API_KEY)}&steamid=${encodeURIComponent(steam64Id)}&include_appinfo=1&include_played_free_games=1`;
  const json = await fetchJson(url);
  const games = json?.response?.games;
  if (!Array.isArray(games)) return null;
  const map = new Map();
  for (const g of games) {
    map.set(String(g.appid), g);
  }
  return map;
}

async function fetchGameAchievementsProgress(steam64Id, appId, ownedEntry, tz) {
  const playtimeHours = Math.round(((ownedEntry.playtime_forever || 0) / 60) * 10) / 10;
  const playtime2WeeksHours = Math.round(((ownedEntry.playtime_2weeks || 0) / 60) * 10) / 10;
  const lastPlayedTs = Number(ownedEntry.rtime_last_played || 0);
  const lastPlayed = lastPlayedTs > 0 ? formatDateTime(tz, new Date(lastPlayedTs * 1000), false) : '';

  const base = {
    owned: true,
    playtimeHours,
    playtime2WeeksHours,
    lastPlayed,
    lastPlayedTs,
    unlockedCount: 0,
    totalCount: 0,
    percent: 0,
    recentAchievements: []
  };

  if (!STEAM_API_KEY) return base;

  const [playerJson, schemaJson] = await Promise.all([
    fetchJson(`https://api.steampowered.com/ISteamUserStats/GetPlayerAchievements/v1/?key=${encodeURIComponent(STEAM_API_KEY)}&steamid=${encodeURIComponent(steam64Id)}&appid=${appId}&l=russian`, 1),
    fetchJson(`https://api.steampowered.com/ISteamUserStats/GetSchemaForGame/v2/?key=${encodeURIComponent(STEAM_API_KEY)}&appid=${appId}&l=russian`, 1)
  ]);

  const playerAchs = playerJson?.playerstats?.achievements;
  if (!Array.isArray(playerAchs) || playerAchs.length === 0) return base;

  const schemaMap = new Map();
  for (const s of (schemaJson?.game?.availableGameStats?.achievements || [])) {
    schemaMap.set(s.name, s);
  }

  const unlocked = playerAchs.filter((a) => a.achieved === 1);
  base.totalCount = playerAchs.length;
  base.unlockedCount = unlocked.length;
  base.percent = Math.round((unlocked.length / playerAchs.length) * 100);

  base.recentAchievements = unlocked
    .sort((a, b) => (b.unlocktime || 0) - (a.unlocktime || 0))
    .slice(0, 5)
    .map((a) => {
      const sc = schemaMap.get(a.apiname) || {};
      return {
        apiName: a.apiname,
        name: a.name || sc.displayName || a.apiname,
        desc: a.description || sc.description || '',
        icon: sc.icon || '',
        unlockTime: a.unlocktime || 0
      };
    });

  return base;
}

// ============================================================================
// ЗАДАЧИ ОБНОВЛЕНИЯ БАЗ
// ============================================================================
function getAllRequestedGames(root) {
  const list = [];
  for (const [key, val] of Object.entries(root)) {
    if (key === '_metadata_' || key === '_wishlist_' || !Array.isArray(val)) continue;
    for (const g of val) if (g && typeof g === 'object') list.push(g);
  }
  return list;
}

async function runPricesUpdate(settings, todayStr, nowStr) {
  console.log('[prices] Старт пакетного обновления цен Steam...');
  const gamesRoot = await readJsonSafe(GAMES_PATH, { _metadata_: {} });
  const wlRoot = await readJsonSafe(WISHLIST_PATH, { _metadata_: {}, games: [] });

  const reqGames = getAllRequestedGames(gamesRoot);
  const wlGames = Array.isArray(wlRoot.games) ? wlRoot.games : [];

  const allIds = [...reqGames, ...wlGames].map((g) => String(g.steamAppId || '')).filter((id) => /^\d+$/.test(id));
  if (!allIds.length) {
    console.log('[prices] Нет игр со Steam AppID.');
    return;
  }

  const { priceMap, primaryBrowse } = await fetchSmartPricesBatch(allIds);

  let updatedGames = 0;
  for (const g of reqGames) {
    const id = String(g.steamAppId || '');
    const p = priceMap.get(id);
    if (!p) continue;
    g.price = p.price;
    g.originalPrice = p.originalPrice;
    g.discountPercent = p.discountPercent;
    g.isFree = p.isFree;
    g.datePriceUpdated = todayStr;

    // Заодно чиним битый постер, если стоит старый без хэша или заглушка
    if (!g.poster || g.poster.includes('via.placeholder.com') || g.poster.includes('cdn.cloudflare.steamstatic.com')) {
      const { poster, backdrop } = await resolvePosterAndBackdrop(id, primaryBrowse.get(id), null);
      if (poster) g.poster = poster;
      if (!g.backdrop && backdrop) g.backdrop = backdrop;
    }
    updatedGames++;
  }

  let updatedWl = 0;
  for (const w of wlGames) {
    const id = String(w.steamAppId || '');
    const p = priceMap.get(id);
    if (!p) continue;
    w.price = p.price;
    w.originalPrice = p.originalPrice;
    w.discountPercent = p.discountPercent;
    w.isFree = p.isFree;
    w.datePriceUpdated = todayStr;

    if (!w.poster || w.poster.includes('via.placeholder.com') || w.poster.includes('cdn.cloudflare.steamstatic.com')) {
      const { poster, backdrop } = await resolvePosterAndBackdrop(id, primaryBrowse.get(id), null);
      if (poster) w.poster = poster;
      if (!w.backdrop && backdrop) w.backdrop = backdrop;
    }
    updatedWl++;
  }

  if (updatedGames > 0) {
    gamesRoot._metadata_ = { ...(gamesRoot._metadata_ || {}), lastUpdated: nowStr };
    await writeJson(GAMES_PATH, gamesRoot);
  }
  if (updatedWl > 0) {
    wlRoot._metadata_ = { ...(wlRoot._metadata_ || {}), lastUpdated: nowStr };
    await writeJson(WISHLIST_PATH, wlRoot);
  }
  console.log(`[prices] Обновлено: Игры=${updatedGames}, Вишлист=${updatedWl}`);
}

async function runGamesFullUpdate(settings, todayStr, nowStr) {
  console.log('[games_full] Полное обновление данных RequestedGames.json...');
  const gamesRoot = await readJsonSafe(GAMES_PATH, { _metadata_: {} });
  const reqGames = getAllRequestedGames(gamesRoot);
  const allIds = reqGames.map((g) => String(g.steamAppId || '')).filter((id) => /^\d+$/.test(id));
  if (!allIds.length) return;

  const { priceMap, primaryBrowse } = await fetchSmartPricesBatch(allIds);
  let updated = 0;

  for (const g of reqGames) {
    const id = String(g.steamAppId || '');
    if (!/^\d+$/.test(id)) continue;
    const fresh = await fetchSteamAppDetailsFull(
      id,
      settings.steamRegion || 'UA',
      settings.maxGameScreenshots || 10,
      primaryBrowse.get(id),
      priceMap.get(id),
      todayStr
    );
    if (fresh) {
      applySteamFieldsSafe(g, fresh);
      updated++;
    }
    await sleep(1200);
  }

  gamesRoot._metadata_ = { ...(gamesRoot._metadata_ || {}), lastUpdated: nowStr };
  await writeJson(GAMES_PATH, gamesRoot);
  console.log(`[games_full] Обновлено игр: ${updated} / ${reqGames.length}`);
}

async function runWishlistSync(settings, todayStr, nowStr, forceFull = false) {
  const steam64Id = String(settings.steam64Id || '').trim();
  if (!/^\d{17}$/.test(steam64Id)) {
    console.log('[wishlist] Пропуск: не указан корректный 17-значный steam64Id в data/site-settings.json.');
    return;
  }

  console.log(`[wishlist] Синхронизация Вишлиста Steam (${forceFull ? 'полная' : 'инкрементальная'})...`);
  const wlApiUrl = `https://api.steampowered.com/IWishlistService/GetWishlist/v1/?steamid=${steam64Id}` + (STEAM_API_KEY ? `&key=${encodeURIComponent(STEAM_API_KEY)}` : '');
  const wlResp = await fetchJson(wlApiUrl);
  const steamItems = wlResp?.response?.items;

  if (!Array.isArray(steamItems)) {
    console.log('[wishlist] Не удалось получить список желаемого Steam (проверь открытость профиля). Файл не изменён.');
    return;
  }

  const ownedMap = await fetchOwnedGamesMap(steam64Id);
  const steamWlMap = new Map();
  for (const it of steamItems) {
    const id = String(it.appid);
    if (ownedMap && ownedMap.has(id)) continue; // Купленные игры гарантированно убираем из вишлиста
    steamWlMap.set(id, it);
  }

  const wlRoot = await readJsonSafe(WISHLIST_PATH, { _metadata_: {}, games: [] });
  const existingArr = Array.isArray(wlRoot.games) ? wlRoot.games : [];

  // 1. Оставляем только те, что всё ещё в желаемом и не куплены
  const kept = [];
  const existingById = new Map();
  let removedCount = 0;

  for (const item of existingArr) {
    const id = String(item.steamAppId || '');
    if (!id || steamWlMap.has(id)) {
      kept.push(item);
      if (id) existingById.set(id, item);
    } else {
      removedCount++;
    }
  }

  // 2. Пакетно запрашиваем цены и ассеты для всех актуальных игр вишлиста
  const activeIds = [...steamWlMap.keys()];
  const { priceMap, primaryBrowse } = activeIds.length
    ? await fetchSmartPricesBatch(activeIds)
    : { priceMap: new Map(), primaryBrowse: new Map() };

  // 3. Добавляем новые и при forceFull обновляем старые
  let addedCount = 0;
  let refreshedCount = 0;

  for (const [id, stItem] of steamWlMap.entries()) {
    const existing = existingById.get(id);
    if (!existing) {
      const fresh = await fetchSteamAppDetailsFull(
        id,
        settings.steamRegion || 'UA',
        settings.maxGameScreenshots || 10,
        primaryBrowse.get(id),
        priceMap.get(id),
        todayStr
      );
      if (fresh) {
        const addedDate = stItem.date_added
          ? formatDateTime(settings.ianaTimeZone, new Date(stItem.date_added * 1000), false)
          : todayStr;
        kept.push({
          ...fresh,
          status: 'В вишлисте',
          dateRequested: addedDate,
          showReviewText: false
        });
        addedCount++;
      }
      await sleep(1200);
    } else if (forceFull) {
      const fresh = await fetchSteamAppDetailsFull(
        id,
        settings.steamRegion || 'UA',
        settings.maxGameScreenshots || 10,
        primaryBrowse.get(id),
        priceMap.get(id),
        todayStr
      );
      if (fresh) {
        applySteamFieldsSafe(existing, fresh);
        refreshedCount++;
      }
      await sleep(1200);
    } else {
      const p = priceMap.get(id);
      if (p) {
        existing.price = p.price;
        existing.originalPrice = p.originalPrice;
        existing.discountPercent = p.discountPercent;
        existing.isFree = p.isFree;
        existing.datePriceUpdated = todayStr;
      }
    }
  }

  wlRoot._metadata_ = {
    ...(wlRoot._metadata_ || {}),
    streamer: settings.streamerName || wlRoot._metadata_?.streamer || '',
    lastUpdated: nowStr
  };
  wlRoot.games = kept;
  await writeJson(WISHLIST_PATH, wlRoot);
  console.log(`[wishlist] Итог: всего=${kept.length}, добавлено=${addedCount}, удалено(купл/убр)=${removedCount}, обновлено=${refreshedCount}`);
}

async function runLibraryAndProgressSync(settings, nowStr, includeLibrary = true) {
  const steam64Id = String(settings.steam64Id || '').trim();
  if (!STEAM_API_KEY || !/^\d{17}$/.test(steam64Id)) {
    console.log('[library/progress] Пропуск: нужен STEAM_WEB_API_KEY (Secret) и steam64Id в site-settings.json.');
    return;
  }

  console.log('[library/progress] Получаем список купленных игр Steam...');
  const ownedMap = await fetchOwnedGamesMap(steam64Id);
  if (!ownedMap) {
    console.log('[library/progress] Steam не вернул библиотеку (проверь приватность профиля и STEAM_WEB_API_KEY).');
    return;
  }

  // А) Обновляем прогресс (часы + ачивки) для заказных игр в RequestedGames.json
  const gamesRoot = await readJsonSafe(GAMES_PATH, { _metadata_: {} });
  const reqGames = getAllRequestedGames(gamesRoot);
  let reqProgUpdated = 0;

  for (const g of reqGames) {
    const id = String(g.steamAppId || '');
    const owned = ownedMap.get(id);
    if (!owned) continue;

    const prevTs = Number(g.steamProgress?.lastPlayedTs || -1);
    const curTs = Number(owned.rtime_last_played || 0);
    const curHours = Math.round(((owned.playtime_forever || 0) / 60) * 10) / 10;

    if (!g.steamProgress || prevTs !== curTs || g.steamProgress.playtimeHours !== curHours) {
      g.steamProgress = await fetchGameAchievementsProgress(steam64Id, id, owned, settings.ianaTimeZone);
      reqProgUpdated++;
      await sleep(300);
    }
  }
  if (reqProgUpdated > 0) {
    gamesRoot._metadata_ = { ...(gamesRoot._metadata_ || {}), lastUpdated: nowStr };
    await writeJson(GAMES_PATH, gamesRoot);
  }
  console.log(`[progress] Обновлён прогресс заказных игр: ${reqProgUpdated}`);

  if (!includeLibrary) return;

  // Б) Обновляем отдельную базу SteamLibrary.json (только лично купленные игры)
  const libRoot = await readJsonSafe(LIBRARY_PATH, { _metadata_: {}, games: [] });
  const existingMap = new Map((libRoot.games || []).map((g) => [String(g.steamAppId), g]));

  const newIds = [...ownedMap.keys()].filter((id) => !existingMap.has(id));
  const browseNew = newIds.length
    ? await fetchStoreBrowseBatch(newIds, settings.steamRegion || 'UA', { include_basic_info: true })
    : new Map();

  const updatedLib = [];
  let achFetchBudget = 25; // Не более 25 новых запросов ачивок за один прогон (бережно к API)

  for (const [id, owned] of ownedMap.entries()) {
    let entry = existingMap.get(id);
    if (!entry) {
      const storeItem = browseNew.get(id);
      const { poster, backdrop } = await resolvePosterAndBackdrop(id, storeItem, null);
      const releaseTs = storeItem?.release?.steam_release_date;
      const year = releaseTs ? String(new Date(releaseTs * 1000).getUTCFullYear()) : '';

      entry = {
        steamAppId: id,
        title: storeItem?.name || owned.name || `App ${id}`,
        year,
        poster: poster || `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${id}/header.jpg`,
        backdrop: backdrop || '',
        overview: decodeHtml(storeItem?.basic_info?.short_description || ''),
        steamProgress: null
      };
    }

    const prevTs = Number(entry.steamProgress?.lastPlayedTs || -1);
    const curTs = Number(owned.rtime_last_played || 0);
    const curHours = Math.round(((owned.playtime_forever || 0) / 60) * 10) / 10;

    if ((!entry.steamProgress || prevTs !== curTs || entry.steamProgress.playtimeHours !== curHours) && owned.playtime_forever > 0 && achFetchBudget > 0) {
      entry.steamProgress = await fetchGameAchievementsProgress(steam64Id, id, owned, settings.ianaTimeZone);
      achFetchBudget--;
      await sleep(250);
    } else if (!entry.steamProgress) {
      entry.steamProgress = {
        owned: true,
        playtimeHours: curHours,
        playtime2WeeksHours: Math.round(((owned.playtime_2weeks || 0) / 60) * 10) / 10,
        lastPlayed: curTs > 0 ? formatDateTime(settings.ianaTimeZone, new Date(curTs * 1000), false) : '',
        lastPlayedTs: curTs,
        unlockedCount: 0,
        totalCount: 0,
        percent: 0,
        recentAchievements: []
      };
    }

    updatedLib.push(entry);
  }

  updatedLib.sort((a, b) => (b.steamProgress?.lastPlayedTs || 0) - (a.steamProgress?.lastPlayedTs || 0) || (b.steamProgress?.playtimeHours || 0) - (a.steamProgress?.playtimeHours || 0));

  libRoot._metadata_ = {
    streamer: settings.streamerName || '',
    totalGames: updatedLib.length,
    lastUpdated: nowStr
  };
  libRoot.games = updatedLib;
  await writeJson(LIBRARY_PATH, libRoot);
  console.log(`[library] Библиотека Steam обновлена: всего игр=${updatedLib.length}, новых=${newIds.length}`);
}

// ============================================================================
// TMDB: БЕРЕЖНОЕ ОБНОВЛЕНИЕ КИНО (RequestedMovies.json)
// ============================================================================
function formatRuntime(mins) {
  if (!mins || mins <= 0) return 'Неизвестно';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h} ч ${m} мин`;
  return h > 0 ? `${h} ч` : `${m} мин`;
}

function formatMoney(val) {
  if (!val || val <= 0) return '0 $';
  return Math.round(val).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' $';
}

function determineMovieType(d, mt) {
  const isAnim = (d.genres || []).some((g) => g.id === 16);
  const isJp = (d.original_language || '').toLowerCase() === 'ja' || (d.origin_country || []).includes('JP');
  if (isAnim && isJp) return 'Аниме';
  if (isAnim) return 'Мультфильм';
  return mt === 'tv' ? 'Сериал' : 'Фильм';
}

async function fetchTmdbMovieFull(tmdbId, mediaType, settings) {
  const mt = mediaType === 'tv' ? 'tv' : 'movie';
  const append = mt === 'tv' ? 'credits,videos,images,content_ratings' : 'credits,videos,images,release_dates';
  const url = `https://api.themoviedb.org/3/${mt}/${tmdbId}?api_key=${encodeURIComponent(TMDB_API_KEY)}&language=ru-RU&append_to_response=${append}&include_image_language=ru,en,null&include_video_language=ru,en`;
  const d = await fetchJson(url);
  if (!d || !d.id) return null;

  const title = (mt === 'tv' ? d.name : d.title) || (mt === 'tv' ? d.original_name : d.original_title) || '';
  const dateStr = (mt === 'tv' ? d.first_air_date : d.release_date) || '';
  const year = dateStr.length >= 4 ? dateStr.slice(0, 4) : '';

  const runtimeMins = mt === 'tv'
    ? (d.episode_run_time?.[0] || d.last_episode_to_air?.runtime || 0)
    : (d.runtime || 0);

  let ageRating = 'Нет данных';
  if (mt === 'movie') {
    const res = d.release_dates?.results || [];
    const pick = (iso) => res.find((r) => r.iso_3166_1 === iso)?.release_dates?.find((x) => x.certification?.trim())?.certification?.trim();
    const ru = pick('RU'), us = pick('US');
    if (ru) ageRating = /^\d+$/.test(ru) ? `${ru}+` : ru;
    else if (us) ageRating = us;
  } else {
    const res = d.content_ratings?.results || [];
    const pick = (iso) => res.find((r) => r.iso_3166_1 === iso)?.rating?.trim();
    const ru = pick('RU'), us = pick('US');
    if (ru) ageRating = /^\d+$/.test(ru) ? `${ru}+` : ru;
    else if (us) ageRating = us;
  }

  const bannedList = String(settings.bannedStudios || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bannedFound = [], safeFound = [];
  for (const pc of (d.production_companies || [])) {
    const name = (pc.name || '').trim();
    if (!name) continue;
    const low = name.toLowerCase();
    if (bannedList.some((b) => low.includes(b) || b.includes(low))) bannedFound.push(`🔴 ${name}`);
    else safeFound.push(`🟢 ${name}`);
  }
  const studios = bannedFound.length && safeFound.length
    ? `${bannedFound.join(', ')} | ${safeFound.join(', ')}`
    : (bannedFound.join(', ') || safeFound.join(', ') || 'Нет данных');

  let director = { name: 'Нет данных', photo: '' };
  if (mt === 'tv' && d.created_by?.[0]) {
    director = {
      name: d.created_by[0].name || 'Нет данных',
      photo: d.created_by[0].profile_path ? `https://image.tmdb.org/t/p/w185${d.created_by[0].profile_path}` : ''
    };
  } else {
    const dir = (d.credits?.crew || []).find((c) => (c.job || '').toLowerCase() === 'director');
    if (dir) {
      director = {
        name: dir.name || 'Нет данных',
        photo: dir.profile_path ? `https://image.tmdb.org/t/p/w185${dir.profile_path}` : ''
      };
    }
  }

  const cast = (d.credits?.cast || []).slice(0, 6).map((a) => ({
    name: a.name || '',
    photo: a.profile_path ? `https://image.tmdb.org/t/p/w185${a.profile_path}` : ''
  }));

  const ytVids = (d.videos?.results || []).filter((v) => v.site === 'YouTube' && v.key);
  const pickedVid = ytVids.find((v) => v.iso_639_1 === 'ru' && v.type === 'Trailer')
    || ytVids.find((v) => v.type === 'Trailer')
    || ytVids[0];

  const maxFrames = Number(settings.maxMovieFrames ?? 15);
  const frames = (d.images?.backdrops || []).slice(0, maxFrames).map((b) => `https://image.tmdb.org/t/p/w1280${b.file_path}`);

  return {
    tmdbId: d.id,
    mediaType: mt,
    title,
    year,
    type: determineMovieType(d, mt),
    poster: d.poster_path ? `https://image.tmdb.org/t/p/w500${d.poster_path}` : '',
    backdrop: d.backdrop_path ? `https://image.tmdb.org/t/p/w1280${d.backdrop_path}` : '',
    tmdbRating: d.vote_average > 0 ? Number(d.vote_average).toFixed(1) : '',
    ageRating,
    genres: (d.genres || []).map((g) => (g.name || '').trim().toLowerCase()).filter(Boolean).join(', '),
    tagline: d.tagline || '',
    studios,
    overview: d.overview || '',
    director,
    cast,
    runtime: formatRuntime(runtimeMins),
    seasons: d.number_of_seasons || 0,
    episodes: d.number_of_episodes || 0,
    budget: formatMoney(d.budget || 0),
    revenue: formatMoney(d.revenue || 0),
    trailer: pickedVid ? `https://www.youtube.com/watch?v=${pickedVid.key}` : '',
    frames
  };
}

async function runMoviesFullUpdate(settings, nowStr) {
  if (!TMDB_API_KEY) {
    console.log('[movies_full] Пропуск: не задан секрет TMDB_API_KEY.');
    return;
  }
  console.log('[movies_full] Старт бережного обновления RequestedMovies.json...');
  const root = await readJsonSafe(MOVIES_PATH, { _metadata_: {} });
  const movies = [];
  for (const [k, v] of Object.entries(root)) {
    if (k === '_metadata_' || !Array.isArray(v)) continue;
    for (const m of v) if (m && typeof m === 'object') movies.push(m);
  }

  let updated = 0;
  for (const m of movies) {
    const tId = Number(m.tmdbId || m.id || 0);
    if (!tId) continue;

    let mt = String(m.mediaType || '').toLowerCase();
    const explicit = mt === 'movie' || mt === 'tv';
    if (!explicit) {
      const tl = String(m.type || '').toLowerCase();
      mt = (tl.includes('сериал') || (tl.includes('аниме') && (m.seasons > 0 || m.episodes > 0))) ? 'tv' : 'movie';
    }

    let fresh = await fetchTmdbMovieFull(tId, mt, settings);
    if (!fresh && !explicit) {
      fresh = await fetchTmdbMovieFull(tId, mt === 'tv' ? 'movie' : 'tv', settings);
    }

    if (fresh) {
      // Обновляются ТОЛЬКО поля TMDB; altPoster, kinopoiskId, status, ourRating, bannedTimings и все метки не трогаем
      for (const [key, val] of Object.entries(fresh)) {
        if ((key === 'poster' || key === 'backdrop' || key === 'title' || key === 'overview') && !val) continue;
        m[key] = val;
      }
      updated++;
    }
    await sleep(450);
  }

  root._metadata_ = { ...(root._metadata_ || {}), lastUpdated: nowStr };
  await writeJson(MOVIES_PATH, root);
  console.log(`[movies_full] Обновлено фильмов: ${updated} / ${movies.length}`);
}

// ============================================================================
// ТОЧКА ВХОДА
// ============================================================================
async function main() {
  const settings = await readJsonSafe(SETTINGS_PATH, {});
  const tz = settings.ianaTimeZone || 'Asia/Baku';
  const todayStr = formatDateTime(tz, new Date(), false);
  const nowStr = formatDateTime(tz, new Date(), true);

  console.log(`=== Cloud Updater | Режим: ${MODE} | Дата: ${nowStr} (${tz}) ===`);

  if (MODE === 'prices') {
    await runPricesUpdate(settings, todayStr, nowStr);
  } else if (MODE === 'games_full') {
    await runGamesFullUpdate(settings, todayStr, nowStr);
    await runLibraryAndProgressSync(settings, nowStr, false);
  } else if (MODE === 'wishlist') {
    await runWishlistSync(settings, todayStr, nowStr, false);
  } else if (MODE === 'wishlist_full') {
    await runWishlistSync(settings, todayStr, nowStr, true);
  } else if (MODE === 'library') {
    await runLibraryAndProgressSync(settings, nowStr, true);
  } else if (MODE === 'progress') {
    await runLibraryAndProgressSync(settings, nowStr, false);
  } else if (MODE === 'movies_full') {
    await runMoviesFullUpdate(settings, nowStr);
  } else if (MODE === 'daily') {
    await runPricesUpdate(settings, todayStr, nowStr);
    await runWishlistSync(settings, todayStr, nowStr, false);
    await runLibraryAndProgressSync(settings, nowStr, true);
  } else if (MODE === 'all') {
    await runGamesFullUpdate(settings, todayStr, nowStr);
    await runWishlistSync(settings, todayStr, nowStr, true);
    await runLibraryAndProgressSync(settings, nowStr, true);
    await runMoviesFullUpdate(settings, nowStr);
  } else {
    throw new Error(`Неизвестный режим: ${MODE}`);
  }
}

main().catch((err) => {
  console.error('Fatal updater error:', err);
  process.exit(1);
});