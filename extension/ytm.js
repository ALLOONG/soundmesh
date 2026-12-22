// 在 YouTube Music 里运行：回报“现在放哪首歌、放到第几秒、封面”。平常每 0.25 秒一次，
// 拖动、暂停、倍速、卡住缓冲时“马上”回报（分页在后台时浏览器会把定时器放慢到 1 秒一次，事件不会）；
// SoundMesh 按上一首、下一首、播放、暂停、拖进度时照做；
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
    const art = (md?.artwork || []).slice(-1)[0]?.src || document.querySelector('ytmusic-player-bar img')?.src || '';
    const cover = art.replace(/=w\d+-h\d+[^/]*$/, '=w544-h544-l90-rj'); // 要大一点的封面
    return { title, artist, cover: /^https:/.test(cover) ? cover : '', album: md?.album || '', pos: v.currentTime, dur: Number.isFinite(v.duration) ? v.duration : 0, paused: v.paused || v.seeking || v.readyState < 3, rate: v.playbackRate || 1, t: Date.now() };
  }
  let last = '';
  function report(force) {
    const n = now(); if (!n) return;
    const sig = `${n.title}|${n.artist}|${n.cover}|${Math.round(n.pos * 4)}|${n.paused}|${n.rate}`;
    if (sig === last && !force) return; last = sig;
    try { chrome.storage.local.set({ smNow: n }); } catch {}
  }
  setInterval(() => report(), 250);
  for (const ev of ['seeking', 'seeked', 'play', 'playing', 'pause', 'waiting', 'ratechange', 'loadedmetadata', 'timeupdate']) document.addEventListener(ev, (e) => { if (e.target?.tagName === 'VIDEO') report(ev !== 'timeupdate'); }, true);
  document.addEventListener('visibilitychange', () => report(true));

  function control(cmd, val) {
    const v = document.querySelector('video'), hit = (sel) => document.querySelector(sel)?.click();
    if (cmd === 'next') hit('ytmusic-player-bar .next-button');
    else if (cmd === 'prev') hit('ytmusic-player-bar .previous-button');
    else if (!v) return;
    else if (cmd === 'play') v.play().catch(() => hit('#play-pause-button'));
    else if (cmd === 'pause') v.pause();
    else if (cmd === 'seek' && Number.isFinite(val)) v.currentTime = Math.max(0, Math.min(val, (v.duration || val) - 0.5));
  }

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
  chrome.storage.onChanged.addListener((ch) => { const c = ch.smCmd?.newValue; if (!c || Date.now() - c.t > 5000) return; if (c.scrape) scrape(c.scrape); else if (c.ctl) control(c.ctl, c.val); });
})();
