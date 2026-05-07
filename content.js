(function () {
  'use strict';

  const P = 'ytbt';
  let triggerBtn = null;
  let panel = null;
  let currentTracks = [];
  let currentParagraphs = [];
  let lastSource = null;
  let lastVideoId = null;

  // ── Utilities ─────────────────────────────────────────────────────────────

  function formatTime(sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function el(tag, cls) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    return node;
  }

  function text(str) { return document.createTextNode(str); }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function cleanYouTubeTranscriptRowText(rowText, timestampText) {
    const escapedTimestamp =
      timestampText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    return rowText
      .replace(new RegExp(`^\\s*${escapedTimestamp}\\s*`), ' ')
      .replace(/\b\d+\s+minutes?,\s+\d+\s+seconds?(?=[A-Za-z]|\s|$)/gi, ' ')
      .replace(/\b\d+\s+seconds?(?=[A-Za-z]|\s|$)/gi, ' ')
      .replace(/\b\d+\s+minutes?(?=[A-Za-z]|\s|$)/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getUrlParamKeys(url) {
    try {
      if (!url || typeof url !== 'string') return [];
      return [...new URL(url).searchParams.keys()];
    } catch {
      return [];
    }
  }

  function showMessage(type, msg, detail) {
    const c = document.getElementById(`${P}-content`);
    if (!c) return;
    c.replaceChildren();
    const p = el('p', `${P}-${type}`);
    p.appendChild(text(msg));
    if (detail) {
      p.appendChild(el('br'));
      const small = el('small');
      small.appendChild(text(detail));
      p.appendChild(small);
    }
    c.appendChild(p);
  }

  // ── Caption track extraction ───────────────────────────────────────────────
  // Primary: background worker runs executeScript in world:MAIN, querying
  // #movie_player.getPlayerResponse() first (freshest baseUrls).
  // Fallback: parse captionTracks out of raw <script> tag text.

  function extractTracksFromPage() {
    return new Promise(resolve => {
      chrome.runtime.sendMessage({ type: 'getTracks' }, resp => {
        if (chrome.runtime.lastError) {
          console.warn('[ytbt] getTracks error:', chrome.runtime.lastError.message);
          return resolve(fallbackExtractTracks());
        }
        lastSource = resp?.source ?? null;
        lastVideoId = resp?.videoId ?? null;
        const tracks = resp?.tracks || [];
        if (tracks.length) return resolve(tracks);
        const fallback = fallbackExtractTracks();
        if (fallback.length) lastSource = 'script_fallback';
        resolve(fallback);
      });
    });
  }

  function fallbackExtractTracks() {
    for (const script of document.querySelectorAll('script')) {
      const src = script.textContent;
      if (!src.includes('"captionTracks"')) continue;
      const key = '"captionTracks":';
      let pos = src.indexOf(key);
      while (pos !== -1) {
        const arrStart = src.indexOf('[', pos + key.length);
        if (arrStart === -1) break;
        let depth = 0, end = -1;
        for (let i = arrStart; i < arrStart + 200_000 && i < src.length; i++) {
          const c = src[i];
          if (c === '[' || c === '{') depth++;
          else if (c === ']' || c === '}') { depth--; if (depth === 0) { end = i; break; } }
        }
        if (end !== -1) {
          try {
            const tracks = JSON.parse(src.slice(arrStart, end + 1));
            if (Array.isArray(tracks) && tracks.length && tracks[0].baseUrl) return tracks;
          } catch { /* try next */ }
        }
        pos = src.indexOf(key, pos + 1);
      }
    }
    return [];
  }

  // ── Track selection ────────────────────────────────────────────────────────
  // Priority: non-ASR UI lang → non-ASR English → any non-ASR →
  //           ASR UI lang → ASR English → first

  function selectBestTrack(tracks) {
    if (!tracks.length) return null;
    console.table(tracks.map((t, i) => ({
      i,
      languageCode: t.languageCode,
      kind: t.kind || 'manual',
      name: t.name?.simpleText,
      vssId: t.vssId,
      hasBaseUrl: !!t.baseUrl,
      baseUrlType: typeof t.baseUrl,
      paramKeys: getUrlParamKeys(t.baseUrl).join(','),
    })));
    const uiLang = (navigator.language || 'en').split('-')[0].toLowerCase();
    const preds = [
      t => t.kind !== 'asr' && (t.languageCode || '').toLowerCase().startsWith(uiLang),
      t => t.kind !== 'asr' && (t.languageCode || '').toLowerCase().startsWith('en'),
      t => t.kind !== 'asr',
      t => t.kind === 'asr' && (t.languageCode || '').toLowerCase().startsWith(uiLang),
      t => t.kind === 'asr' && (t.languageCode || '').toLowerCase().startsWith('en'),
      () => true,
    ];
    for (const pred of preds) {
      const match = tracks.find(pred);
      if (match) return match;
    }
    return tracks[0];
  }

  // ── Background fetch proxy ─────────────────────────────────────────────────

  function bgFetchUrl(url) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'fetchTranscriptUrl', url }, resp => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!resp?.ok) return reject(new Error(`HTTP ${resp?.status ?? '?'} ${resp?.statusText ?? ''} ${resp?.error ?? ''}`));
        resolve(resp);
      });
    });
  }

  // ── Transcript fetch & parse ───────────────────────────────────────────────
  // Only use the exact captionTrack.baseUrl — never rebuild from video ID.
  // Set fmt=json3 for JSON, remove fmt for XML. Last resort: DOM scraping.

  async function fetchTranscript(track) {
    const diag = {
      phase: 'start',
      source: lastSource,
      trackCount: currentTracks.length,
      selectedTrack: {
        languageCode: track.languageCode,
        kind: track.kind ?? 'manual',
        name: track.name?.simpleText,
        vssId: track.vssId,
        baseUrlParamKeys: getUrlParamKeys(track.baseUrl),
      },
      json3: null,
      xml: null,
      domFallback: { opened: false, segmentCount: 0 },
    };

    console.log('[ytbt] selected track debug', {
      source: lastSource,
      videoId: lastVideoId,
      trackCount: currentTracks.length,
      selectedTrack: diag.selectedTrack,
    });

    if (!track?.baseUrl || typeof track.baseUrl !== 'string') {
      console.error('[ytbt] invalid selected track', track);
      throw new Error('Selected caption track has no valid baseUrl');
    }

    // json3 — preserve all baseUrl params, only set fmt
    diag.phase = 'json3';
    const jsonUrl = new URL(track.baseUrl);
    jsonUrl.searchParams.set('fmt', 'json3');
    try {
      const r = await bgFetchUrl(jsonUrl.toString());
      diag.json3 = { status: r.status, contentType: r.contentType, bodyLength: r.bodyLength };
      if (r.ok && r.bodyLength > 0) return parseJson3(r.text);
      if (r.ok && r.bodyLength === 0) console.warn('[ytbt] empty_json3_body');
    } catch (e) {
      diag.json3 = { error: e.message };
    }

    // XML — remove fmt so YouTube returns its default XML format
    diag.phase = 'xml';
    const xmlUrl = new URL(track.baseUrl);
    xmlUrl.searchParams.delete('fmt');
    try {
      const r = await bgFetchUrl(xmlUrl.toString());
      diag.xml = { status: r.status, contentType: r.contentType, bodyLength: r.bodyLength };
      if (r.ok && r.bodyLength > 0) return parseXml(r.text);
    } catch (e) {
      diag.xml = { error: e.message };
    }

    // DOM fallback
    diag.phase = 'dom';
    try {
      return await scrapeDomTranscript(diag);
    } catch (e) {
      console.error('[ytbt] all strategies failed', diag);
      throw new Error(`Transcript unavailable. Debug: ${diag.phase} — ${e.message}`);
    }
  }

  function parseJson3(raw) {
    const data = JSON.parse(raw);
    const segs = [];
    for (const ev of data.events || []) {
      if (!ev.segs) continue;
      const str = ev.segs.map(s => (s.utf8 || '').replace(/\n/g, ' ')).join('').trim();
      if (!str) continue;
      segs.push({ start: ev.tStartMs / 1000, dur: (ev.dDurationMs || 3000) / 1000, text: str });
    }
    if (!segs.length) throw new Error('No segments in json3 response');
    return groupParagraphs(segs);
  }

  function parseXml(raw) {
    const doc = new DOMParser().parseFromString(raw, 'text/xml');
    if (doc.querySelector('parsererror'))
      throw new Error('XML parsererror: ' + doc.querySelector('parsererror').textContent.slice(0, 80));
    const nodes = [...doc.querySelectorAll('text')];
    if (!nodes.length) throw new Error('No <text> elements in XML response');
    const segs = nodes.map(t => ({
      start: parseFloat(t.getAttribute('start') || '0'),
      dur: parseFloat(t.getAttribute('dur') || '3'),
      text: t.textContent.trim(),
    })).filter(s => s.text);
    if (!segs.length) throw new Error('All XML segments were empty');
    return groupParagraphs(segs);
  }

  function groupParagraphs(segs) {
    const out = [];
    let buf = [];
    const flush = () => {
      if (!buf.length) return;
      out.push({ start: buf[0].start, text: buf.map(s => s.text).join(' ').replace(/\s+/g, ' ').trim() });
      buf = [];
    };
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i], next = segs[i + 1];
      buf.push(seg);
      const gap = next ? next.start - (seg.start + seg.dur) : Infinity;
      const words = buf.reduce((n, s) => n + s.text.split(/\s+/).length, 0);
      if (gap > 1.5 || (/[.!?]["']?$/.test(seg.text) && words >= 15) || words >= 60) flush();
    }
    flush();
    return out;
  }

  // ── DOM fallback ───────────────────────────────────────────────────────────

  const PANEL_SELECTORS = [
    'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]',
    'ytd-transcript-renderer',
    'ytd-transcript-segment-list-renderer',
    '[target-id*="transcript"]',
    '[class*="transcript"]',
    '#panels',
  ];

  const TRANSCRIPT_BTN_LABELS =
    /show transcript|open transcript|view transcript|transcript anzeigen|transkript anzeigen|transkript|transcript/i;

  function getRenderedSegments() {
    console.log('[ytbt] scanning transcript DOM');

    const modernRows = document.querySelectorAll('transcript-segment-view-model');

    if (modernRows.length) {
      console.log('[ytbt] modern transcript rows', modernRows.length);

      const segs = [...modernRows].flatMap(row => {
        const tsEl = row.querySelector('.ytwTranscriptSegmentViewModelTimestamp');
        if (!tsEl) return [];

        const timestampText = tsEl.textContent.trim();
        const rowText = row.textContent?.replace(/\s+/g, ' ').trim() || '';
        const transcriptText = cleanYouTubeTranscriptRowText(rowText, timestampText);

        if (!transcriptText) return [];

        const parts = timestampText.split(':').map(Number);
        const start = parts.length === 3
          ? parts[0] * 3600 + parts[1] * 60 + parts[2]
          : (parts[0] || 0) * 60 + (parts[1] || 0);

        return [{ start, dur: 5, text: transcriptText }];
      });

      const seen = new Set();
      const unique = segs.filter(s => {
        const key = `${s.start}|${s.text}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      console.log('[ytbt] modern transcript extracted segments', unique.length, unique.slice(0, 5));
      return unique;
    }

    const els = document.querySelectorAll('ytd-transcript-segment-renderer');
    if (els.length) {
      console.log('[ytbt] transcript renderer count', els.length);
      return [...els].flatMap(node => {
        const tsEl = node.querySelector('.segment-timestamp, [class*="timestamp"], yt-formatted-string[class*="timestamp"]');
        const txtEl = node.querySelector('.segment-text, yt-formatted-string.segment-text, yt-formatted-string:not([class*="timestamp"])');
        if (!tsEl || !txtEl) return [];
        const parts = tsEl.textContent.trim().split(':').map(Number);
        const start = parts.length === 3
          ? parts[0] * 3600 + parts[1] * 60 + parts[2]
          : (parts[0] || 0) * 60 + (parts[1] || 0);
        const txt = txtEl.textContent.trim();
        return txt ? [{ start, dur: 5, text: txt }] : [];
      });
    }

    // Global timestamp fallback: modern YouTube may not expose ytd-transcript-segment-renderer
    const TS_RE = /^(\d+:)?\d{1,2}:\d{2}$/;

    const timestampNodes = [...document.querySelectorAll('*')].filter(n => {
      const t = n.textContent?.trim() || '';
      if (!TS_RE.test(t)) return false;

      if (n.closest(`#${P}-panel`)) return false;
      if (n.closest('.ytp-chrome-bottom')) return false;
      if (n.closest('.html5-video-player')) return false;
      if (n.closest('.ytp-tooltip')) return false;
      if (n.closest('.ytp-progress-bar-container')) return false;

      if (n.closest('ytd-watch-next-secondary-results-renderer')) return false;
      if (n.closest('#secondary')) return false;
      if (n.closest('ytd-compact-video-renderer')) return false;
      if (n.closest('ytd-rich-item-renderer')) return false;
      if (n.closest('ytd-video-renderer')) return false;

      const allowedRoot = n.closest(
        'ytd-engagement-panel-section-list-renderer[target-id*="transcript"], ' +
        'ytd-video-description-transcript-section-renderer, ' +
        'ytd-transcript-renderer, ' +
        'ytd-transcript-segment-list-renderer, ' +
        'transcript-segment-view-model, ' +
        'timeline-item-view-model, ' +
        'macro-markers-panel-item-view-model, ' +
        '.ytwTranscriptSegmentViewModelHost, ' +
        '.ytwMacroMarkersPanelItemViewModelHost'
      );

      if (!allowedRoot) return false;

      return true;
    });

    console.log('[ytbt] global timestamp nodes', timestampNodes.length);

    const segs = timestampNodes.flatMap(tsNode => {
      const timestampText = tsNode.textContent.trim();

      let row = tsNode.parentElement;
      for (let depth = 0; row && depth < 6; depth++, row = row.parentElement) {
        const rowText = row.textContent?.replace(/\s+/g, ' ').trim() || '';
        if (!rowText) continue;
        if (!rowText.includes(timestampText)) continue;

        const candidateText = rowText
          .replace(timestampText, ' ')
          .replace(/\s+/g, ' ')
          .trim();

        if (
          candidateText.length >= 3 &&
          !TS_RE.test(candidateText) &&
          !/show transcript|transcript anzeigen|transkript/i.test(candidateText)
        ) {
          const parts = timestampText.split(':').map(Number);
          const start = parts.length === 3
            ? parts[0] * 3600 + parts[1] * 60 + parts[2]
            : (parts[0] || 0) * 60 + (parts[1] || 0);
          return [{ start, dur: 5, text: candidateText }];
        }
      }

      return [];
    });

    const seen = new Set();
    const unique = segs.filter(s => {
      const key = `${s.start}|${s.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    console.log('[ytbt] global timestamp extracted segments', unique.length, unique.slice(0, 5));

    return unique;
  }

  async function tryOpenTranscriptPanel() {
    // Modern YouTube transcript teaser section
    const transcriptSection = document.querySelector(
      'ytd-video-description-transcript-section-renderer'
    );

    if (transcriptSection) {
      console.log('[ytbt] found transcript teaser section');

      const primaryBtn = transcriptSection.querySelector(
        '#primary-button button, ' +
        '#primary-button yt-button-shape button, ' +
        'ytd-button-renderer button, ' +
        'tp-yt-paper-button'
      );

      if (primaryBtn) {
        console.log('[ytbt] clicking primary transcript button', primaryBtn);
        primaryBtn.click();

        const expandBtn = document.querySelector(
          'tp-yt-paper-button#expand, button#expand'
        );
        if (expandBtn) {
          console.log('[ytbt] clicking expand button');
          expandBtn.click();
        }

        await sleep(4000);
        return true;
      }
    }

    // Fallback generic button scan
    const candidates = [
      ...document.querySelectorAll(
        [
          'button',
          'yt-button-shape button',
          'ytd-button-renderer button',
          'tp-yt-paper-button',
        ].join(',')
      )
    ];

    for (const btn of candidates) {
      const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.textContent || ''}`.trim();
      if (TRANSCRIPT_BTN_LABELS.test(label)) {
        console.log('[ytbt] fallback transcript click', label);
        btn.click();
        await sleep(4000);
        return true;
      }
    }

    console.log('[ytbt] no transcript button found');
    return false;
  }

  async function waitForTranscriptRender(timeout = 15000) {
    return new Promise(resolve => {
      const started = Date.now();

      const check = () => {
        const segmentRows = document.querySelectorAll(
          'ytd-transcript-segment-renderer, transcript-segment-view-model, .ytwTranscriptSegmentViewModelTimestamp'
        );

        const timestampRows = [...document.querySelectorAll('*')].filter(el => {
          const txt = el.textContent?.trim() || '';
          return /^(\d+:)?\d{1,2}:\d{2}$/.test(txt)
            && !el.closest('.ytp-chrome-bottom')
            && !el.closest('.html5-video-player');
        });

        if (segmentRows.length || timestampRows.length) {
          console.log('[ytbt] actual transcript rows detected', {
            segmentRows: segmentRows.length,
            timestampRows: timestampRows.length,
          });
          observer.disconnect();
          return resolve(true);
        }

        if (Date.now() - started > timeout) {
          observer.disconnect();
          return resolve(false);
        }
      };

      const observer = new MutationObserver(check);

      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
      });

      check();

      const interval = setInterval(() => {
        if (Date.now() - started > timeout) {
          clearInterval(interval);
        }
        check();
      }, 500);
    });
  }

  async function scrapeDomTranscript(diag) {
    let segs = getRenderedSegments();
    if (segs.length) {
      console.log('[ytbt] DOM: reusing', segs.length, 'already-rendered segments');
      if (diag) diag.domFallback.segmentCount = segs.length;
      return groupParagraphs(segs);
    }

    const opened = await tryOpenTranscriptPanel();
    if (diag) diag.domFallback.opened = opened;

    console.log('[ytbt] transcript panel open attempt', {
      opened,
      selectors: PANEL_SELECTORS.map(s => ({
        selector: s,
        found: !!document.querySelector(s),
      })),
    });

    const rendered = await waitForTranscriptRender(15000);

    console.log('[ytbt] transcript render wait result', rendered);

    segs = getRenderedSegments();

    if (segs.length) {
      console.log('[ytbt] DOM: scraped', segs.length, 'segments');
      if (diag) diag.domFallback.segmentCount = segs.length;
      return groupParagraphs(segs);
    }

    throw new Error("Transcript panel did not render segments within 15s");
  }

  // ── Panel UI ───────────────────────────────────────────────────────────────

  function seekTo(sec) {
    const video = document.querySelector('video');
    if (video) { video.currentTime = sec; video.play(); }
  }

  function appendHighlighted(container, str, query) {
    if (!query) { container.appendChild(text(str)); return; }
    const re = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
    let last = 0, m;
    while ((m = re.exec(str)) !== null) {
      if (m.index > last) container.appendChild(text(str.slice(last, m.index)));
      const mark = el('mark');
      mark.appendChild(text(m[0]));
      container.appendChild(mark);
      last = re.lastIndex;
    }
    if (last < str.length) container.appendChild(text(str.slice(last)));
  }

  function renderParagraphs(paragraphs, query) {
    const container = document.getElementById(`${P}-content`);
    if (!container) return;
    container.replaceChildren();
    const q = (query || '').trim().toLowerCase();
    let count = 0;
    for (const p of paragraphs) {
      if (q && !p.text.toLowerCase().includes(q)) continue;
      count++;
      const item = el('div', `${P}-para`);
      const ts = el('button', `${P}-ts`);
      ts.appendChild(text(formatTime(p.start)));
      ts.addEventListener('click', () => seekTo(p.start));
      const textEl = el('p', `${P}-text`);
      appendHighlighted(textEl, p.text, q);
      item.appendChild(ts);
      item.appendChild(textEl);
      container.appendChild(item);
    }
    if (!count && q) {
      const msg = el('p', `${P}-empty`);
      msg.appendChild(text(`No results for "${query}"`));
      container.appendChild(msg);
    }
  }

  function buildPanel(tracks) {
    const pnl = el('div');
    pnl.id = `${P}-panel`;

    const header = el('div', `${P}-header`);
    const title = el('h2');
    title.appendChild(text('Transcript'));
    const closeBtn = el('button', `${P}-icon-btn`);
    closeBtn.title = 'Close';
    closeBtn.appendChild(text('✕'));
    closeBtn.addEventListener('click', closePanel);
    header.appendChild(title);
    header.appendChild(closeBtn);

    const toolbar = el('div', `${P}-toolbar`);

    const searchInput = el('input');
    searchInput.type = 'text';
    searchInput.className = `${P}-search`;
    searchInput.id = `${P}-search`;
    searchInput.placeholder = 'Search transcript…';
    searchInput.addEventListener('input', () =>
      renderParagraphs(currentParagraphs, searchInput.value)
    );
    toolbar.appendChild(searchInput);

    if (tracks.length > 1) {
      const langSelect = el('select', `${P}-lang`);
      for (const track of tracks) {
        const opt = el('option');
        opt.value = track.baseUrl;
        opt.appendChild(text(track.name?.simpleText || track.languageCode || 'Unknown'));
        langSelect.appendChild(opt);
      }
      const best = selectBestTrack(tracks);
      if (best) langSelect.value = best.baseUrl;

      langSelect.addEventListener('change', async () => {
        showMessage('loading', 'Loading…');
        try {
          const selected = tracks.find(t => t.baseUrl === langSelect.value) || tracks[0];
          currentParagraphs = await fetchTranscript(selected);
          renderParagraphs(currentParagraphs, document.getElementById(`${P}-search`)?.value);
        } catch (err) {
          showMessage('error', 'Failed to load transcript.', err.message);
        }
      });
      toolbar.appendChild(langSelect);
    }

    const copyBtn = el('button', `${P}-btn`);
    copyBtn.appendChild(text('Copy all'));
    copyBtn.addEventListener('click', () => {
      const txt = currentParagraphs.map(p => `[${formatTime(p.start)}] ${p.text}`).join('\n\n');
      navigator.clipboard.writeText(txt).then(() => {
        copyBtn.replaceChildren(text('Copied!'));
        setTimeout(() => copyBtn.replaceChildren(text('Copy all')), 1500);
      });
    });
    toolbar.appendChild(copyBtn);

    pnl.appendChild(header);
    pnl.appendChild(toolbar);
    const content = el('div', `${P}-content`);
    content.id = `${P}-content`;
    pnl.appendChild(content);
    return pnl;
  }

  // ── Panel open / close / toggle ────────────────────────────────────────────

  async function openPanel() {
    if (panel) {
      panel.classList.add(`${P}-open`);
      triggerBtn?.classList.add('active');
      return;
    }

    currentTracks = await extractTracksFromPage();
    panel = buildPanel(currentTracks);
    document.body.appendChild(panel);
    requestAnimationFrame(() => {
      panel.classList.add(`${P}-open`);
      triggerBtn?.classList.add('active');
    });

    if (!currentTracks.length) {
      showMessage('error', 'No captions found for this video.', 'Make sure the video has captions and try reloading the page.');
      return;
    }

    showMessage('loading', 'Loading transcript…');

    try {
      const track = selectBestTrack(currentTracks);
      currentParagraphs = await fetchTranscript(track);
      renderParagraphs(currentParagraphs);
    } catch (err) {
      console.error('[ytbt]', err);
      showMessage('error', 'Could not load transcript.', err.message);
    }
  }

  function closePanel() {
    panel?.classList.remove(`${P}-open`);
    triggerBtn?.classList.remove('active');
  }

  function togglePanel() {
    if (panel?.classList.contains(`${P}-open`)) closePanel();
    else openPanel();
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  function teardown() {
    panel?.remove(); panel = null;
    triggerBtn?.remove(); triggerBtn = null;
    currentTracks = []; currentParagraphs = [];
    lastSource = null; lastVideoId = null;
  }

  function init() {
    if (document.getElementById(`${P}-trigger`)) return;
    triggerBtn = el('button');
    triggerBtn.id = `${P}-trigger`;
    triggerBtn.title = 'Show beautified transcript';
    triggerBtn.appendChild(text('📄 Transcript'));
    triggerBtn.addEventListener('click', togglePanel);
    document.body.appendChild(triggerBtn);
  }

  document.addEventListener('yt-navigate-finish', () => {
    teardown();
    setTimeout(init, 600);
  });

  init();
})();
