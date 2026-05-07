chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;

  // ── Get caption tracks from the page's JS context ──────────────────────────
  // Priority 1: #movie_player.getPlayerResponse() — live state, freshest baseUrls
  // Priority 2: ytd-watch-flexy.playerData
  // Priority 3: window.ytInitialPlayerResponse — stale after SPA nav, last resort
  if (msg.type === 'getTracks') {
    if (tabId == null) {
      console.error('[ytbt bg] getTracks: no sender.tab.id');
      sendResponse({ tracks: [], source: null, videoId: null, trackMeta: [] });
      return true;
    }

    chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const player = document.querySelector('#movie_player');
        const fromPlayer = player?.getPlayerResponse?.();

        const fromFlexy = document.querySelector('ytd-watch-flexy')?.playerData;

        const fromWindow = window.ytInitialPlayerResponse;

        let source = null, response = null;
        if (fromPlayer?.captions)      { source = 'movie_player'; response = fromPlayer; }
        else if (fromFlexy?.captions)  { source = 'watch_flexy';  response = fromFlexy; }
        else if (fromWindow?.captions) { source = 'window';       response = fromWindow; }

        const tracks =
          response?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];

        return {
          source,
          videoId: response?.videoDetails?.videoId || null,
          tracks,
          trackMeta: tracks.map(t => ({
            languageCode: t.languageCode,
            kind: t.kind,
            name: t.name?.simpleText,
            vssId: t.vssId,
            isTranslatable: t.isTranslatable,
            baseUrlParamKeys: t.baseUrl ? [...new URL(t.baseUrl).searchParams.keys()] : [],
          })),
        };
      },
    })
      .then(results => {
        console.log('[ytbt bg] getTracks result', results?.[0]?.result?.source, results?.[0]?.result?.tracks?.length);
        const r = results?.[0]?.result || {};
        console.log('[ytbt bg] getTracks detail', {
          source: r.source,
          videoId: r.videoId,
          trackCount: r.tracks?.length ?? 0,
          trackMeta: r.trackMeta,
        });
        sendResponse({
          tracks: r.tracks || [],
          source: r.source || null,
          videoId: r.videoId || null,
          trackMeta: r.trackMeta || [],
        });
      })
      .catch(err => {
        console.error('[ytbt bg] getTracks error:', err.message);
        sendResponse({ tracks: [], source: null, videoId: null, trackMeta: [] });
      });
    return true;
  }

  // ── Proxy fetch to avoid content-script CORS restrictions ─────────────────
  // Primary: service worker fetch with credentials.
  // Fallback: if SW returns HTTP 200 with empty body, retry from MAIN world
  // (YouTube may require the request to originate from the page context).
  if (msg.type === 'fetchTranscriptUrl') {
    const url = msg.url;
    console.log('[ytbt bg] fetchTranscriptUrl', {
      paramKeys: [...new URL(url).searchParams.keys()],
      url: url.slice(0, 120),
    });

    (async () => {
      // ── 1. Service-worker fetch ──────────────────────────────────────────
      let swResult;
      try {
        const r = await fetch(url, {
          method: 'GET',
          credentials: 'include',
          redirect: 'follow',
          headers: { 'Accept': 'application/json,text/xml,text/vtt,*/*' },
        });
        const txt = await r.text();
        const ct = r.headers.get('content-type') || '';
        const finalParamKeys = r.redirected ? [...new URL(r.url).searchParams.keys()] : [];
        swResult = {
          ok: r.ok,
          status: r.status,
          statusText: r.statusText,
          contentType: ct,
          redirected: r.redirected,
          finalUrlParamKeys: finalParamKeys,
          bodyLength: txt.length,
          text: txt,
        };
      } catch (err) {
        console.error('[ytbt bg] fetchTranscriptUrl SW error:', err.message);
        swResult = {
          ok: false, status: 0, statusText: '', contentType: '',
          redirected: false, finalUrlParamKeys: [],
          bodyLength: 0, text: '', error: err.message,
        };
      }

      console.log('[ytbt bg] fetchTranscriptUrl SW', {
        status: swResult.status,
        bodyLength: swResult.bodyLength,
        contentType: swResult.contentType,
      });

      if (swResult.ok && swResult.bodyLength > 0) {
        sendResponse(swResult);
        return;
      }

      // ── 2. MAIN-world fetch fallback ─────────────────────────────────────
      // If SW got 200 but empty body, YouTube may require the fetch to come
      // from the page context rather than the extension service worker.
      if (swResult.ok && swResult.bodyLength === 0 && tabId != null) {
        console.log('[ytbt bg] fetchTranscriptUrl: empty body from SW, retrying from MAIN world');
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            args: [url],
            func: async (fetchUrl) => {
              const r = await fetch(fetchUrl, {
                credentials: 'include',
                redirect: 'follow',
                headers: { Accept: 'application/json,text/xml,text/vtt,*/*' },
              });
              const txt = await r.text();
              return {
                ok: r.ok,
                status: r.status,
                statusText: r.statusText,
                contentType: r.headers.get('content-type') || '',
                bodyLength: txt.length,
                text: txt,
              };
            },
          });
          const mainResult = results?.[0]?.result;
          console.log('[ytbt bg] fetchTranscriptUrl MAIN world', {
            status: mainResult?.status,
            bodyLength: mainResult?.bodyLength,
            contentType: mainResult?.contentType,
          });
          if (mainResult?.ok && mainResult?.bodyLength > 0) {
            sendResponse({
              ...mainResult,
              redirected: false,
              finalUrlParamKeys: [],
            });
            return;
          }
        } catch (err) {
          console.error('[ytbt bg] fetchTranscriptUrl MAIN world error:', err.message);
        }
      }

      sendResponse(swResult);
    })();
    return true;
  }
});
