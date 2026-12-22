// 在 SoundMesh 主机页面里运行：
// 1. 把“画面该延后多少”转交给影片页面（delay.js）
// 2. 把 YouTube Music 现在放的歌、进度、抄下来的歌词转交给 SoundMesh 页面（歌词功能）
document.documentElement.dataset.smExt = '1.5';
window.addEventListener('message', (e) => {
  const d = e.data;
  if (e.source !== window || !d) return;
  try {
    if (d.__soundmesh === 'videoDelay') chrome.storage.local.set({ smDelay: { ms: d.ms, live: d.live, t: Date.now() } });
    else if (d.__soundmesh === 'scrapeLyrics') chrome.storage.local.set({ smCmd: { scrape: d.key, t: Date.now() } });
    else if (d.__soundmesh === 'playerCtl') chrome.storage.local.set({ smCmd: { ctl: d.cmd, val: d.val, t: Date.now() } });
  } catch {}
});
const post = (type, v) => window.postMessage({ __soundmesh: type, ...v }, location.origin);
try {
  chrome.storage.onChanged.addListener((ch) => {
    if (ch.smNow?.newValue) post('nowPlaying', ch.smNow.newValue);
    if (ch.smYtmLyrics?.newValue) post('ytmLyrics', ch.smYtmLyrics.newValue);
  });
  chrome.storage.local.get('smNow', (r) => { if (r?.smNow && Date.now() - r.smNow.t < 5000) post('nowPlaying', r.smNow); });
} catch {}
// 扩展弹窗送来的“分页声音”通行证，转交给 SoundMesh 页面
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m?.type === 'tabStream') { post('tabStream', { id: m.id, title: m.title }); reply({ ok: true }); }
});
