// 在 YouTube Music 里运行：每 0.25 秒回报“现在放哪首歌、放到第几秒”；
// SoundMesh 要的时候，打开“歌词”分页把 YouTube Music 自己的歌词抄下来（之后切回原本的分页）。
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const text = (sel) => document.querySelector(sel)?.textContent?.trim() || '';
  function now() {
    const v = document.querySelector('video');
    const md = navigator.mediaSession?.metadata;
    const title = md?.title || text('ytmusic-player-bar .title');
    if (!v || !title) return null;
    const artist = md?.artist || text('ytmusic-player-bar .byline a') || text('ytmusic-player-bar .byline').split('•')[0].trim();
    return { title, artist, album: md?.album || '', pos: v.currentTime, dur: Number.isFinite(v.duration) ? v.duration : 0, paused: v.paused, rate: v.playbackRate || 1, t: Date.now() };
  }
  let last = '';
  setInterval(() => {
    const n = now(); if (!n) return;
    const sig = `${n.title}|${n.artist}|${Math.round(n.pos * 4)}|${n.paused}`;
    if (sig === last) return; last = sig;
    try { chrome.storage.local.set({ smNow: n }); } catch {}
  }, 250);

  let busy = false;
  async function scrape(key) {
    if (busy) return; busy = true;
    const done = (lyrics, why) => { try { chrome.storage.local.set({ smYtmLyrics: { key, text: lyrics, why, t: Date.now() } }); } catch {} busy = false; };
    const tabs = [...document.querySelectorAll('ytmusic-player-page tp-yt-paper-tab, tp-yt-paper-tab')];
    const lyricTab = tabs.find((t) => /lyrics|歌词|歌詞|lirik|letra|paroles/i.test(t.textContent));
    if (!lyricTab) return done(null, 'no-tab');
    if (lyricTab.getAttribute('aria-disabled') === 'true' || lyricTab.hasAttribute('disabled')) return done(null, 'none');
    const before = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
    lyricTab.click();
    for (let i = 0; i < 50; i++) {
      await sleep(150);
      const el = document.querySelector('ytmusic-description-shelf-renderer .description, ytmusic-description-shelf-renderer yt-formatted-string.non-expandable, ytmusic-description-shelf-renderer yt-formatted-string');
      // 换行可能是“显示出来的换行”或“原始文字里的换行”：哪个有换行就用哪个
      const shown = el?.innerText || '', raw = el?.textContent || '';
      const lyrics = (shown.includes('\n') ? shown : raw.includes('\n') ? raw : shown).trim();
      if (lyrics && lyrics.length > 20) { if (before && before !== lyricTab) before.click(); return done(lyrics, 'ok'); }
      if (i > 15 && document.querySelector('ytmusic-tab-renderer ytmusic-message-renderer')) break; // “没有歌词”
    }
    if (before && before !== lyricTab) before.click();
    done(null, 'none');
  }
  chrome.storage.onChanged.addListener((ch) => { const c = ch.smCmd?.newValue; if (c?.scrape && Date.now() - c.t < 5000) scrape(c.scrape); });
})();
