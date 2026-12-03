// ==UserScript==
// @name         Ozon: сохранение видео из отзывов
// @namespace    https://github.com/digushok/videosave
// @version      1.1.0
// @description  Находит видео в отзывах Ozon (mp4 и HLS/m3u8) и позволяет скачать их одним кликом
// @match        https://www.ozon.ru/*
// @match        https://ozon.ru/*
// @match        https://*.ozon.ru/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      ozone.ru
// @connect      ozon.ru
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const LOG = (...a) => console.log('%c[OzonVideo]', 'color:#005bff;font-weight:bold', ...a);

  // Видео отзывов Ozon: https://vr-1.ozone.ru/sashimi/video-72/<ID>/asset_1_h264.mp4?type=review&fragmented=true
  const OZON_VIDEO_RE = /ozone\.ru\/(?:sashimi\/)?video-\d+\/[^/?#"'\s]+\/[^?#"'\s]+/i;
  const MEDIA_RE = /\.(?:m3u8|mp4|webm|mov)(?:[?#]|$)/i;
  const looksLikeVideo = (u) => !!u && (MEDIA_RE.test(u) || OZON_VIDEO_RE.test(u));
  const URL_IN_TEXT_RE = /https?:(?:\/\/|\\\/\\\/|\\u002F\\u002F)[^\s"'<>\\]*?(?:\\\/|\/|\\u002F)[^\s"'<>]*?\.(?:m3u8|mp4|webm|mov)(?:\?[^\s"'<>\\]*)?/gi;

  const found = new Map(); // key -> {url, kind, source, time, id}

  // ---------------------------------------------------------------------------
  // Сбор ссылок
  // ---------------------------------------------------------------------------
  function normalizeUrl(raw) {
    const u = String(raw).replace(/\\u002F/gi, '/').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');
    try {
      const url = new URL(u, location.href);
      url.searchParams.delete('sw-prefetch'); // служебный параметр service worker'а
      return url.href;
    } catch { return null; }
  }

  // Один и тот же файл приходит с разных хостов vr-N и с разными параметрами — считаем его одним
  function keyOf(url) {
    const m = url.match(/\/video-\d+\/([^/?#]+)\/([^/?#]+)/i);
    return m ? `ozon:${m[1]}/${m[2]}` : url.split('#')[0];
  }
  const videoIdOf = (url) => (url.match(/\/video-\d+\/([^/?#]+)\//i) || [])[1] || null;

  function kindOf(url) {
    const p = url.split('?')[0].toLowerCase();
    if (p.endsWith('.m3u8')) return 'hls';
    if (p.endsWith('.webm')) return 'webm';
    if (p.endsWith('.mov')) return 'mov';
    return 'mp4';
  }

  function isJunk(url) {
    const p = url.split('?')[0].toLowerCase();
    return /\.(ts|m4s|aac)$/.test(p) || /(chunk|segment|frag)[-_]?\d+/.test(p);
  }

  function addUrl(raw, source) {
    if (!raw || /^(blob|data):/i.test(raw)) return null;
    const url = normalizeUrl(raw);
    if (!url || !looksLikeVideo(url) || isJunk(url)) return null;
    const key = keyOf(url);
    if (found.has(key)) return found.get(key);
    const kind = kindOf(url);
    if (kind === 'hls') {
      // вложенные варианты master-плейлиста не нужны
      const dir = url.split('?')[0].replace(/[^/]+$/, '');
      for (const v of found.values()) if (v.kind === 'hls' && v.url.split('?')[0].startsWith(dir)) return v;
    }
    const item = { url, kind, source, time: Date.now(), id: videoIdOf(url) };
    found.set(key, item);
    LOG('найдено видео', source, url);
    scheduleRender();
    return item;
  }

  function scanText(text, source) {
    if (!text || text.length > 20e6) return;
    if (!/\.(m3u8|mp4|webm|mov)/i.test(text)) return;
    if (text.includes('&quot;')) text = text.replace(/&quot;/g, '"');
    const m = text.match(URL_IN_TEXT_RE);
    if (m) m.forEach((u) => addUrl(u, source));
  }

  // fetch
  try {
    const origFetch = W.fetch;
    W.fetch = function (...args) {
      const p = origFetch.apply(this, args);
      try {
        const reqUrl = typeof args[0] === 'string' ? args[0] : args[0] && args[0].url;
        if (looksLikeVideo(reqUrl)) addUrl(reqUrl, 'network');
        p.then((res) => {
          const ct = res.headers.get('content-type') || '';
          if (/json|text|javascript/i.test(ct)) res.clone().text().then((t) => scanText(t, 'api')).catch(() => {});
        }).catch(() => {});
      } catch (e) { /* ignore */ }
      return p;
    };
  } catch (e) { LOG('не удалось перехватить fetch', e); }

  // XHR
  try {
    const XHR = W.XMLHttpRequest.prototype;
    const origOpen = XHR.open;
    XHR.open = function (method, url, ...rest) {
      try {
        if (looksLikeVideo(String(url))) addUrl(String(url), 'network');
        this.addEventListener('load', function () {
          try {
            if (this.responseType === '' || this.responseType === 'text') scanText(this.responseText, 'api');
            else if (this.responseType === 'json' && this.response) scanText(JSON.stringify(this.response), 'api');
          } catch (e) { /* ignore */ }
        });
      } catch (e) { /* ignore */ }
      return origOpen.call(this, method, url, ...rest);
    };
  } catch (e) { LOG('не удалось перехватить XHR', e); }

  // Resource Timing — запросы плеера к видеофайлам
  function scanPerformance() {
    try {
      W.performance.getEntriesByType('resource').forEach((e) => { if (looksLikeVideo(e.name)) addUrl(e.name, 'network'); });
    } catch (e) { /* ignore */ }
  }
  try {
    new W.PerformanceObserver((list) => {
      list.getEntries().forEach((e) => { if (looksLikeVideo(e.name)) addUrl(e.name, 'network'); });
    }).observe({ type: 'resource', buffered: true });
  } catch (e) { /* ignore */ }

  // DOM
  function videoUrlFromEl(v) {
    const cands = [v.currentSrc, v.getAttribute('src')];
    v.querySelectorAll('source').forEach((s) => cands.push(s.getAttribute('src')));
    for (const c of cands) { const it = addUrl(c, 'dom'); if (it) return it; }
    return null;
  }

  function scanDom(root = document) {
    root.querySelectorAll('video').forEach(videoUrlFromEl);
    root.querySelectorAll('[data-src], [data-video], [data-video-url], a[href*="ozone.ru"]').forEach((el) => {
      ['data-src', 'data-video', 'data-video-url', 'href'].forEach((a) => {
        const v = el.getAttribute(a);
        if (looksLikeVideo(v)) addUrl(v, 'dom');
      });
    });
    root.querySelectorAll('script:not([src]), [data-state]').forEach((el) => {
      if (el.__ovScanned) return;
      el.__ovScanned = true;
      scanText(el.getAttribute('data-state') || el.textContent, 'page');
    });
  }

  // ---------------------------------------------------------------------------
  // Загрузка
  // ---------------------------------------------------------------------------
  function gmGet(url, type = 'arraybuffer', onProgress) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: type,
        headers: { Referer: location.origin + '/' },
        onprogress: onProgress,
        onload: (r) => (r.status >= 200 && r.status < 300 ? resolve(r.response) : reject(new Error('HTTP ' + r.status + ' ' + url))),
        onerror: () => reject(new Error('Сетевая ошибка: ' + url)),
        ontimeout: () => reject(new Error('Таймаут: ' + url)),
      });
    });
  }
  const gmText = (url) => gmGet(url, 'text');

  function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
  }

  function baseName(idx, item) {
    const m = location.pathname.match(/product\/(?:[^/]*?-)?(\d+)/);
    const prod = m ? m[1] : 'ozon';
    if (item && item.id) return `ozon_review_${prod}_${item.id}`;
    const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    return `ozon_review_${prod}_${idx}_${ts}`;
  }

  async function downloadDirect(item, idx, setStatus) {
    const buf = await gmGet(item.url, 'arraybuffer', (e) => {
      if (e.total) setStatus(Math.round((e.loaded / e.total) * 100) + '%');
      else setStatus((e.loaded / 1048576).toFixed(1) + ' МБ');
    });
    saveBlob(new Blob([buf], { type: 'video/' + item.kind }), `${baseName(idx, item)}.${item.kind}`);
  }

  // --- HLS ---
  function parseAttrs(s) {
    const out = {};
    s.replace(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g, (_, k, v, q) => { out[k] = q !== undefined ? q : v; return ''; });
    return out;
  }

  async function resolveMedia(url) {
    const text = await gmText(url);
    if (!text.includes('#EXTM3U')) throw new Error('Это не m3u8-плейлист');
    if (!text.includes('#EXT-X-STREAM-INF')) return { media: url, text, audio: null };

    const lines = text.split(/\r?\n/);
    let best = null;
    const audioGroups = {};
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = parseAttrs(l.slice(13));
        if (a.TYPE === 'AUDIO' && a.URI) {
          if (!audioGroups[a['GROUP-ID']] || a.DEFAULT === 'YES') audioGroups[a['GROUP-ID']] = new URL(a.URI, url).href;
        }
      }
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = parseAttrs(l.slice(18));
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
        if (j >= lines.length) continue;
        const bw = parseInt(a.BANDWIDTH || a['AVERAGE-BANDWIDTH'] || '0', 10);
        const res = (a.RESOLUTION || '0x0').split('x').map(Number);
        const score = res[0] * res[1] * 1e6 + bw;
        if (!best || score > best.score) best = { score, uri: new URL(lines[j].trim(), url).href, audio: a.AUDIO };
      }
    }
    if (!best) throw new Error('В master-плейлисте нет вариантов');
    const sub = await resolveMedia(best.uri);
    return { media: sub.media, text: sub.text, audio: best.audio ? audioGroups[best.audio] || null : null };
  }

  function parseMedia(text, url) {
    const lines = text.split(/\r?\n/);
    const segs = [];
    let init = null, key = null, seq = 0;
    for (const raw of lines) {
      const l = raw.trim();
      if (!l) continue;
      if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = parseInt(l.split(':')[1], 10) || 0;
      else if (l.startsWith('#EXT-X-MAP:')) init = new URL(parseAttrs(l.slice(11)).URI, url).href;
      else if (l.startsWith('#EXT-X-KEY:')) {
        const a = parseAttrs(l.slice(11));
        key = a.METHOD === 'NONE' ? null : { method: a.METHOD, uri: new URL(a.URI, url).href, iv: a.IV || null };
      } else if (!l.startsWith('#')) {
        segs.push({ url: new URL(l, url).href, key, seq: seq + segs.length });
      }
    }
    return { segs, init };
  }

  const keyCache = new Map();
  async function decrypt(buf, key, seq) {
    if (!key) return buf;
    if (key.method !== 'AES-128') throw new Error('Шифрование ' + key.method + ' не поддерживается');
    if (!keyCache.has(key.uri)) {
      const raw = await gmGet(key.uri);
      keyCache.set(key.uri, await crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']));
    }
    let iv = new Uint8Array(16);
    if (key.iv) {
      const hex = key.iv.replace(/^0x/i, '').padStart(32, '0');
      for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
    } else {
      new DataView(iv.buffer).setUint32(12, seq);
    }
    return crypto.subtle.decrypt({ name: 'AES-CBC', iv }, keyCache.get(key.uri), buf);
  }

  async function downloadPlaylist(mediaUrl, text, setStatus, label) {
    const { segs, init } = parseMedia(text, mediaUrl);
    if (!segs.length) throw new Error('Пустой плейлист');
    const parts = new Array(segs.length);
    let done = 0, next = 0;
    const worker = async () => {
      while (next < segs.length) {
        const i = next++;
        let attempt = 0;
        for (;;) {
          try {
            parts[i] = await decrypt(await gmGet(segs[i].url), segs[i].key, segs[i].seq);
            break;
          } catch (e) {
            if (++attempt >= 3) throw e;
            await new Promise((r) => setTimeout(r, 700 * attempt));
          }
        }
        done++;
        setStatus(`${label}${Math.round((done / segs.length) * 100)}%`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, segs.length) }, worker));
    if (init) parts.unshift(await gmGet(init));
    const isMp4 = !!init || /\.(m4s|mp4)(\?|$)/i.test(segs[0].url);
    return { parts, ext: isMp4 ? 'mp4' : 'ts' };
  }

  async function downloadHls(item, idx, setStatus) {
    setStatus('плейлист…');
    const { media, text, audio } = await resolveMedia(item.url);
    const v = await downloadPlaylist(media, text, setStatus, audio ? 'видео ' : '');
    const name = baseName(idx, item);
    saveBlob(new Blob(v.parts, { type: v.ext === 'mp4' ? 'video/mp4' : 'video/mp2t' }), `${name}.${v.ext}`);
    if (audio) {
      const at = await gmText(audio);
      const a = await downloadPlaylist(audio, at, setStatus, 'аудио ');
      saveBlob(new Blob(a.parts), `${name}_audio.${a.ext === 'mp4' ? 'm4a' : 'aac.ts'}`);
    }
  }

  async function download(item, idx, btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    const orig = btn.textContent;
    const setStatus = (s) => { btn.textContent = s; };
    try {
      if (item.kind === 'hls') await downloadHls(item, idx, setStatus);
      else await downloadDirect(item, idx, setStatus);
      btn.textContent = '✔ готово';
    } catch (e) {
      console.error('[OzonVideo]', e);
      btn.textContent = '✖ ошибка';
      btn.title = String(e && e.message || e);
    } finally {
      setTimeout(() => { btn.disabled = false; btn.textContent = orig; }, 4000);
    }
  }

  // ---------------------------------------------------------------------------
  // Интерфейс (в Shadow DOM, чтобы стили и перерисовка страницы его не ломали)
  // ---------------------------------------------------------------------------
  const CSS = `
    :host{all:initial}
    *{box-sizing:border-box;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
    #fab{position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#005bff;color:#fff;border:none;
      border-radius:24px;padding:10px 16px;font-weight:600;font-size:14px;line-height:1;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25)}
    #fab[data-n="0"]{background:#8a94a6}
    #panel{position:fixed;right:16px;bottom:66px;z-index:2147483647;width:390px;max-width:calc(100vw - 32px);max-height:60vh;
      overflow:auto;background:#fff;color:#001a34;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.3);font-size:13px;line-height:1.35;display:none}
    #panel.open{display:block}
    header{position:sticky;top:0;background:#fff;padding:10px 12px;border-bottom:1px solid #e5e8ee;display:flex;justify-content:space-between;align-items:center;font-weight:600}
    header button{background:none;border:none;font-size:18px;cursor:pointer;color:#70757e}
    .row{padding:8px 12px;border-bottom:1px solid #f0f2f5}
    .url{word-break:break-all;color:#70757e;font-size:11px;margin:2px 0 6px}
    .tag{display:inline-block;padding:1px 6px;border-radius:6px;background:#eef3ff;color:#005bff;font-size:11px;font-weight:600;margin-right:4px}
    .row button{border:none;border-radius:8px;padding:6px 10px;margin-right:6px;cursor:pointer;font-weight:600;font-size:12px}
    .dl{background:#005bff;color:#fff}.dl:disabled{opacity:.7;cursor:default}
    .cp{background:#eef0f4;color:#001a34}
    .empty{padding:14px 12px;color:#70757e}
    #ovl{position:fixed;z-index:2147483647;display:none;background:rgba(0,91,255,.95);color:#fff;border:none;border-radius:8px;
      padding:7px 11px;font-weight:600;font-size:13px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)}
  `;

  let host, root, fab, panel, list, ovl, renderTimer;
  let hoverVideo = null;

  function ensureUi() {
    if (host && host.isConnected) return;
    const parent = document.body || document.documentElement;
    if (!parent) return;
    if (!host) {
      host = document.createElement('ozon-video-saver');
      root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${CSS}</style>
        <div id="panel"><header><span>Видео на странице</span><button title="Закрыть">×</button></header><div id="list"></div></div>
        <button id="fab" data-n="0">⬇ Видео: 0</button>
        <button id="ovl">⬇ Скачать видео</button>`;
      fab = root.getElementById('fab');
      panel = root.getElementById('panel');
      list = root.getElementById('list');
      ovl = root.getElementById('ovl');
      fab.addEventListener('click', () => togglePanel());
      panel.querySelector('header button').onclick = () => panel.classList.remove('open');
      ovl.addEventListener('click', onOverlayClick);
    }
    // копии без shadow root остаются, если страница пересобрала HTML через innerHTML
    document.querySelectorAll('ozon-video-saver').forEach((el) => { if (el !== host) el.remove(); });
    parent.appendChild(host);
    render();
  }

  function togglePanel(force) {
    ensureUi();
    scanDom();
    scanPerformance();
    panel.classList.toggle('open', force);
    render();
  }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 150);
  }

  function render() {
    if (!fab) return;
    const items = [...found.values()];
    fab.dataset.n = items.length;
    fab.textContent = `⬇ Видео: ${items.length}`;
    if (!panel.classList.contains('open')) return;
    list.textContent = '';
    if (!items.length) {
      list.innerHTML = '<div class="empty">Пока ничего не найдено. Откройте отзыв с видео и запустите воспроизведение — ссылка появится здесь.</div>';
      return;
    }
    items.forEach((item, i) => {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `<div><span class="tag"></span><span class="tag"></span>#${i + 1}</div><div class="url"></div>
        <button class="dl">Скачать</button><button class="cp">Копировать ссылку</button>`;
      const tags = row.querySelectorAll('.tag');
      tags[0].textContent = item.kind.toUpperCase();
      tags[1].textContent = item.source;
      row.querySelector('.url').textContent = item.url;
      const dl = row.querySelector('.dl');
      dl.onclick = () => download(item, i + 1, dl);
      const cp = row.querySelector('.cp');
      cp.onclick = () => {
        GM_setClipboard(item.url);
        cp.textContent = 'Скопировано';
        setTimeout(() => (cp.textContent = 'Копировать ссылку'), 1500);
      };
      list.appendChild(row);
    });
  }

  // Кнопка поверх видео. Плеер Ozon накрывает <video> своими слоями, поэтому
  // видео под курсором ищем по координатам, а кнопку рисуем в своём слое.
  function videoAt(x, y) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.tagName === 'VIDEO') return el;
    }
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      if (r.width > 40 && r.height > 40 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return v;
    }
    return null;
  }

  function placeOverlay() {
    if (!ovl) return;
    if (!hoverVideo || !hoverVideo.isConnected) { ovl.style.display = 'none'; return; }
    const r = hoverVideo.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) { ovl.style.display = 'none'; return; }
    ovl.style.display = 'block';
    ovl.style.top = Math.max(4, r.top + 8) + 'px';
    ovl.style.left = Math.max(4, r.right - ovl.offsetWidth - 8) + 'px';
  }

  let moveRaf = 0;
  function onMouseMove(e) {
    if (moveRaf) return;
    moveRaf = requestAnimationFrame(() => {
      moveRaf = 0;
      if (e.composedPath && e.composedPath().includes(host)) return; // курсор на нашей кнопке
      const v = videoAt(e.clientX, e.clientY);
      if (v !== hoverVideo) {
        hoverVideo = v;
        if (v) videoUrlFromEl(v);
      }
      placeOverlay();
    });
  }

  function onOverlayClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const v = hoverVideo;
    let item = v ? videoUrlFromEl(v) : null;
    if (!item) {
      // src = blob: (MSE) — берём самое свежее найденное видео
      scanPerformance();
      item = [...found.values()].sort((a, b) => b.time - a.time)[0];
    }
    if (item) {
      const idx = [...found.values()].indexOf(item) + 1;
      download(item, idx, ovl);
    } else {
      togglePanel(true);
    }
  }

  // ---------------------------------------------------------------------------
  // Запуск
  // ---------------------------------------------------------------------------
  function start() {
    ensureUi();
    scanDom();
    scanPerformance();
    new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'attributes') {
          if (m.target.tagName === 'VIDEO' || m.target.tagName === 'SOURCE') addUrl(m.target.getAttribute('src'), 'dom');
          continue;
        }
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'VIDEO') videoUrlFromEl(n);
          else if (n.tagName === 'SOURCE') addUrl(n.getAttribute('src'), 'dom');
          else if (n.querySelector && n.querySelector('video, [data-state]')) scanDom(n);
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });

    document.addEventListener('play', (e) => {
      if (e.target.tagName === 'VIDEO') { videoUrlFromEl(e.target); setTimeout(scanPerformance, 1500); }
    }, true);
    document.addEventListener('loadstart', (e) => { if (e.target.tagName === 'VIDEO') videoUrlFromEl(e.target); }, true);
    document.addEventListener('mousemove', onMouseMove, { passive: true, capture: true });
    window.addEventListener('scroll', placeOverlay, { passive: true, capture: true });

    // SPA Ozon может перерисовать страницу и выкинуть наши элементы — возвращаем их
    setInterval(() => { ensureUi(); scanPerformance(); }, 2000);
    LOG('скрипт запущен');
  }

  try { GM_registerMenuCommand('Показать найденные видео', () => togglePanel(true)); } catch (e) { /* ignore */ }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
