// ==UserScript==
// @name         Ozon: сохранение видео из отзывов
// @namespace    https://github.com/digushok/videosave
// @version      1.0.0
// @description  Находит видео в отзывах Ozon (mp4 и HLS/m3u8) и позволяет скачать их одним кликом
// @match        https://www.ozon.ru/*
// @match        https://ozon.ru/*
// @match        https://*.ozon.ru/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const VIDEO_RE = /https?:(?:\/\/|\\\/\\\/|\\u002F\\u002F)[^\s"'<>\\]*?(?:\\\/|\/|\\u002F)[^\s"'<>]*?\.(?:m3u8|mp4|webm|mov)(?:\?[^\s"'<>\\]*)?/gi;
  const found = new Map(); // url -> {url, kind, source, time}

  // ---------------------------------------------------------------------------
  // Сбор ссылок
  // ---------------------------------------------------------------------------
  function normalizeUrl(raw) {
    let u = raw.replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
    try { return new URL(u, location.href).href; } catch { return null; }
  }

  function kindOf(url) {
    const p = url.split('?')[0].toLowerCase();
    if (p.endsWith('.m3u8')) return 'hls';
    if (p.endsWith('.webm')) return 'webm';
    if (p.endsWith('.mov')) return 'mov';
    return 'mp4';
  }

  function isJunk(url) {
    // отсеиваем сегменты и под-плейлисты, чтобы список не засорялся
    const p = url.split('?')[0].toLowerCase();
    return /\.(ts|m4s|aac)$/.test(p) || /(chunk|segment|frag)[-_]?\d+/.test(p);
  }

  function addUrl(raw, source) {
    if (!raw || raw.startsWith('blob:') || raw.startsWith('data:')) return;
    const url = normalizeUrl(raw);
    if (!url || isJunk(url) || found.has(url)) return;
    const kind = kindOf(url);
    // если уже есть master-плейлист из той же папки — вложенные варианты не добавляем
    if (kind === 'hls') {
      const dir = url.split('?')[0].replace(/[^/]+$/, '');
      for (const v of found.values()) {
        if (v.kind === 'hls' && v.url.split('?')[0].startsWith(dir) && v.url !== url) return;
      }
    }
    found.set(url, { url, kind, source, time: Date.now() });
    scheduleRender();
  }

  function scanText(text, source) {
    if (!text || text.length > 20e6) return;
    if (!/\.(m3u8|mp4|webm|mov)/i.test(text)) return;
    const m = text.match(VIDEO_RE);
    if (m) m.forEach((u) => addUrl(u, source));
  }

  // fetch
  try {
    const origFetch = W.fetch;
    W.fetch = function (...args) {
      const p = origFetch.apply(this, args);
      try {
        const reqUrl = typeof args[0] === 'string' ? args[0] : args[0] && args[0].url;
        if (reqUrl && /\.(m3u8|mp4|webm|mov)(\?|$)/i.test(reqUrl)) addUrl(reqUrl, 'network');
        p.then((res) => {
          const ct = res.headers.get('content-type') || '';
          if (/json|text|javascript/i.test(ct)) res.clone().text().then((t) => scanText(t, 'api')).catch(() => {});
        }).catch(() => {});
      } catch (e) { /* ignore */ }
      return p;
    };
  } catch (e) { console.warn('[OzonVideo] fetch hook failed', e); }

  // XHR
  try {
    const XHR = W.XMLHttpRequest.prototype;
    const origOpen = XHR.open;
    XHR.open = function (method, url, ...rest) {
      try {
        if (url && /\.(m3u8|mp4|webm|mov)(\?|$)/i.test(String(url))) addUrl(String(url), 'network');
        this.addEventListener('load', function () {
          try {
            if (this.responseType === '' || this.responseType === 'text') scanText(this.responseText, 'api');
            else if (this.responseType === 'json' && this.response) scanText(JSON.stringify(this.response), 'api');
          } catch (e) { /* ignore */ }
        });
      } catch (e) { /* ignore */ }
      return origOpen.call(this, method, url, ...rest);
    };
  } catch (e) { console.warn('[OzonVideo] XHR hook failed', e); }

  // Resource Timing — ловит запросы, сделанные плеером мимо fetch/XHR
  function scanPerformance() {
    try {
      W.performance.getEntriesByType('resource').forEach((e) => {
        if (/\.(m3u8|mp4|webm|mov)(\?|$)/i.test(e.name)) addUrl(e.name, 'network');
      });
    } catch (e) { /* ignore */ }
  }
  try {
    new W.PerformanceObserver((list) => {
      list.getEntries().forEach((e) => {
        if (/\.(m3u8|mp4|webm|mov)(\?|$)/i.test(e.name)) addUrl(e.name, 'network');
      });
    }).observe({ type: 'resource', buffered: true });
  } catch (e) { /* ignore */ }

  // DOM
  function scanDom(root = document) {
    root.querySelectorAll('video, video source').forEach((el) => {
      addUrl(el.getAttribute('src'), 'dom');
      if (el.currentSrc) addUrl(el.currentSrc, 'dom');
      if (el.tagName === 'VIDEO') attachOverlay(el);
    });
    root.querySelectorAll('[data-src], [data-video], [data-video-url]').forEach((el) => {
      ['data-src', 'data-video', 'data-video-url'].forEach((a) => {
        const v = el.getAttribute(a);
        if (v && /\.(m3u8|mp4|webm|mov)/i.test(v)) addUrl(v, 'dom');
      });
    });
    // состояние, которое Ozon кладёт прямо в HTML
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

  function baseName(idx) {
    const m = location.pathname.match(/product\/(?:[^/]*?-)?(\d+)/);
    const id = m ? m[1] : 'ozon';
    const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    return `ozon_review_${id}_${idx}_${ts}`;
  }

  async function downloadDirect(item, idx, setStatus) {
    const buf = await gmGet(item.url, 'arraybuffer', (e) => {
      if (e.total) setStatus(Math.round((e.loaded / e.total) * 100) + '%');
      else setStatus((e.loaded / 1048576).toFixed(1) + ' МБ');
    });
    saveBlob(new Blob([buf], { type: 'video/' + item.kind }), `${baseName(idx)}.${item.kind}`);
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
    const name = baseName(idx);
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
  // Интерфейс
  // ---------------------------------------------------------------------------
  const CSS = `
    #ov-fab{position:fixed;right:16px;bottom:16px;z-index:2147483646;background:#005bff;color:#fff;border:none;
      border-radius:24px;padding:10px 16px;font:600 14px/1 system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25)}
    #ov-fab[data-n="0"]{background:#8a94a6}
    #ov-panel{position:fixed;right:16px;bottom:66px;z-index:2147483646;width:380px;max-width:calc(100vw - 32px);max-height:60vh;
      overflow:auto;background:#fff;color:#001a34;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.3);
      font:13px/1.35 system-ui,sans-serif;display:none}
    #ov-panel.open{display:block}
    #ov-panel header{position:sticky;top:0;background:#fff;padding:10px 12px;border-bottom:1px solid #e5e8ee;
      display:flex;justify-content:space-between;align-items:center;font-weight:600}
    #ov-panel header button{background:none;border:none;font-size:18px;cursor:pointer;color:#70757e}
    .ov-row{padding:8px 12px;border-bottom:1px solid #f0f2f5}
    .ov-url{word-break:break-all;color:#70757e;font-size:11px;margin:2px 0 6px}
    .ov-tag{display:inline-block;padding:1px 6px;border-radius:6px;background:#eef3ff;color:#005bff;font-size:11px;font-weight:600;margin-right:4px}
    .ov-row button{border:none;border-radius:8px;padding:6px 10px;margin-right:6px;cursor:pointer;font:600 12px system-ui,sans-serif}
    .ov-dl{background:#005bff;color:#fff}.ov-dl:disabled{opacity:.7;cursor:default}
    .ov-cp{background:#eef0f4;color:#001a34}
    .ov-empty{padding:14px 12px;color:#70757e}
    .ov-ovl{position:absolute;top:8px;right:8px;z-index:2147483645;background:rgba(0,91,255,.92);color:#fff;border:none;
      border-radius:8px;padding:6px 10px;font:600 12px system-ui,sans-serif;cursor:pointer;opacity:0;transition:opacity .15s}
    .ov-host:hover>.ov-ovl,.ov-ovl:hover{opacity:1}
  `;

  let fab, panel, list, renderTimer;

  function buildUi() {
    if (fab || !document.body) return;
    GM_addStyle(CSS);
    fab = document.createElement('button');
    fab.id = 'ov-fab';
    fab.title = 'Видео из отзывов';
    fab.addEventListener('click', () => { panel.classList.toggle('open'); scanDom(); scanPerformance(); render(); });
    panel = document.createElement('div');
    panel.id = 'ov-panel';
    panel.innerHTML = '<header><span>Видео на странице</span><button title="Закрыть">×</button></header><div></div>';
    panel.querySelector('header button').onclick = () => panel.classList.remove('open');
    list = panel.lastElementChild;
    document.body.append(panel, fab);
    render();
  }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 200);
  }

  function render() {
    if (!fab) return;
    const items = [...found.values()];
    fab.dataset.n = items.length;
    fab.textContent = `⬇ Видео: ${items.length}`;
    if (!panel.classList.contains('open')) return;
    list.textContent = '';
    if (!items.length) {
      list.innerHTML = '<div class="ov-empty">Пока ничего не найдено. Откройте отзыв с видео (или запустите воспроизведение) — ссылка появится здесь.</div>';
      return;
    }
    items.forEach((item, i) => {
      const row = document.createElement('div');
      row.className = 'ov-row';
      row.innerHTML = `<div><span class="ov-tag">${item.kind.toUpperCase()}</span><span class="ov-tag">${item.source}</span>#${i + 1}</div>
        <div class="ov-url"></div><button class="ov-dl">Скачать</button><button class="ov-cp">Копировать ссылку</button>`;
      row.querySelector('.ov-url').textContent = item.url;
      const dl = row.querySelector('.ov-dl');
      dl.onclick = () => download(item, i + 1, dl);
      row.querySelector('.ov-cp').onclick = (e) => {
        GM_setClipboard(item.url);
        e.target.textContent = 'Скопировано';
        setTimeout(() => (e.target.textContent = 'Копировать ссылку'), 1500);
      };
      list.appendChild(row);
    });
  }

  // Кнопка поверх каждого <video>
  function attachOverlay(video) {
    if (video.__ovAttached) return;
    video.__ovAttached = true;
    const host = video.parentElement;
    if (!host) return;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.classList.add('ov-host');
    const b = document.createElement('button');
    b.className = 'ov-ovl';
    b.textContent = '⬇ Скачать';
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const src = video.currentSrc || video.src;
      if (src && !src.startsWith('blob:')) {
        addUrl(src, 'dom');
        const url = normalizeUrl(src);
        const items = [...found.values()];
        const idx = items.findIndex((x) => x.url === url);
        if (idx >= 0) return download(items[idx], idx + 1, b);
      }
      // blob: (MSE/HLS) — берём самый свежий найденный плейлист
      scanPerformance();
      const hls = [...found.values()].filter((x) => x.kind === 'hls').sort((a, c) => c.time - a.time)[0];
      if (hls) {
        const idx = [...found.values()].indexOf(hls);
        return download(hls, idx + 1, b);
      }
      panel.classList.add('open');
      render();
    }, true);
    host.appendChild(b);
  }

  // Запуск
  function start() {
    buildUi();
    scanDom();
    scanPerformance();
    new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'VIDEO' || n.tagName === 'SOURCE') scanDom(n.parentElement || document);
          else if (n.querySelector && n.querySelector('video, [data-state]')) scanDom(n);
        }
        if (m.type === 'attributes' && m.target.tagName === 'VIDEO') {
          addUrl(m.target.getAttribute('src'), 'dom');
          attachOverlay(m.target);
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    // плеер может стартовать позже — периодически подбираем currentSrc
    document.addEventListener('play', (e) => {
      if (e.target.tagName === 'VIDEO') { addUrl(e.target.currentSrc, 'dom'); attachOverlay(e.target); setTimeout(scanPerformance, 1500); }
    }, true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
