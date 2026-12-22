// 歌词格式：不管来源是什么，全部转成同一种结构（时间单位：秒）
//   行 { t, end, text, words:[字], real }   real＝true 代表每个字的时间是真的；false 代表按字数估计
//   字 { t, end, text, sp }                 sp＝true 代表这个字后面有空格（英文单字之间）
// 认得的格式：普通 LRC、增强 LRC（<mm:ss.xx>字 或 [mm:ss.xx]字）、TTML（Apple Music / AMLL）、
//             LRCLIB 的 lyricsfile（YAML）、JSON（{lines:[{start_ms,end_ms,text,words:[{text,start_ms,end_ms}]}]}）
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

function makeLine(t, end, words, text) {
  const ws = [];
  for (const w of words || []) {
    const raw = String(w.text ?? '');
    if (!raw.trim()) { if (ws.length && raw) ws[ws.length - 1].sp = true; continue; }
    if (/^\s/.test(raw) && ws.length) ws[ws.length - 1].sp = true;
    ws.push({ t: w.t, end: w.end, text: raw.trim(), sp: !!w.sp || /\s$/.test(raw) });
  }
  const good = ws.length > 0 && ws.every((w, i) => Number.isFinite(w.t) && (!i || w.t >= ws[i - 1].t - 0.001));
  // 只有一个“字”却包含整句＝其实是逐句歌词
  const real = good && !(ws.length === 1 && splitWords(ws[0].text).length > 1);
  if (real) ws.forEach((w, i) => { const nx = ws[i + 1]?.t ?? end; if (!Number.isFinite(w.end) || w.end < w.t) w.end = Number.isFinite(nx) ? Math.max(w.t, nx) : w.t + 0.5; });
  const joined = ws.map((w) => w.text + (w.sp ? ' ' : '')).join('').trim();
  return { t: Number.isFinite(t) ? t : ws[0]?.t, end: Number.isFinite(end) ? end : real ? ws[ws.length - 1].end : undefined, text: joined || String(text || '').trim(), words: real ? ws : null, real };
}

export function parseLrc(lrc) {
  const sec = (m, s) => Number(m) * 60 + Number(String(s).replace(':', '.')), out = [];
  const off = Number(/\[offset:\s*([+-]?\d+)\s*\]/i.exec(lrc || '')?.[1] || 0) / 1000; // LRC 规定：正数＝歌词提早
  for (const raw of String(lrc || '').split(/\r?\n/)) {
    const head = /^\s*((?:\[\d+:\d+(?:[.:]\d+)?\]\s*)+)(.*)$/.exec(raw);
    if (!head) continue;
    const starts = [...head[1].matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g)].map((m) => sec(m[1], m[2]) - off);
    const body = head[2], marks = [...body.matchAll(/[<[](\d+):(\d+(?:[.:]\d+)?)[>\]]/g)];
    if (marks.length) {
      const words = [], first = body.slice(0, marks[0].index);
      if (first.trim()) words.push({ t: starts[starts.length - 1], text: first });
      marks.forEach((m, i) => words.push({ t: sec(m[1], m[2]) - off, text: body.slice(m.index + m[0].length, marks[i + 1]?.index ?? body.length) }));
      let end; if (!words[words.length - 1].text.trim()) end = words.pop().t; // 最后一个空标签＝这句唱完的时间
      if (words.length) { words.forEach((w, i) => { w.end = words[i + 1]?.t ?? end; }); out.push(makeLine(starts[0], end, words)); }
    } else for (const t of starts) out.push(makeLine(t, undefined, null, body));
  }
  out.sort((a, b) => a.t - b.t);
  return out.filter((l, i) => l.text || (out[i + 1] && out[i + 1].t - l.t > 3)); // 空行只留下“真的有间奏”的
}

export function parseTtml(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) return [];
  const sec = (s) => { if (!s) return undefined; const v = String(s).trim(); if (/^[\d.]+ms$/.test(v)) return parseFloat(v) / 1000; return v.replace(/s$/, '').split(':').reduce((a, x) => a * 60 + Number(x), 0); };
  const out = [];
  for (const p of doc.getElementsByTagNameNS('*', 'p')) {
    const words = []; let plain = '';
    for (const n of p.childNodes) {
      if (n.nodeType === 3) {
        plain += n.data;
        if (/\S/.test(n.data)) words.push({ t: NaN, text: n.data });
        else if (words.length && /[ \u3000]/.test(n.data) && !n.data.includes('\n')) words[words.length - 1].sp = true;
      } else if (n.nodeType === 1) {
        if (/^x-/.test(n.getAttribute('ttm:role') || '')) continue; // 和声、翻译、拼音不算主歌词
        plain += n.textContent; words.push({ t: sec(n.getAttribute('begin')), end: sec(n.getAttribute('end')), text: n.textContent });
      }
    }
    const l = makeLine(sec(p.getAttribute('begin')), sec(p.getAttribute('end')), words, plain);
    if (l.text && Number.isFinite(l.t)) out.push(l);
  }
  return out.sort((a, b) => a.t - b.t);
}

// JSON / LRCLIB lyricsfile：同一种结构
export function fromDoc(d) {
  const ms = (o, k) => { const v = o?.[k + '_ms'] ?? o?.[k + 'Ms']; return Number.isFinite(v) ? v / 1000 : undefined; };
  return (Array.isArray(d?.lines) ? d.lines : []).map((l) => makeLine(ms(l, 'start'), ms(l, 'end'), (l.words || []).map((w) => ({ t: ms(w, 'start'), end: ms(w, 'end'), text: w.text })), l.text))
    .filter((l) => l.text && Number.isFinite(l.t)).sort((a, b) => a.t - b.t);
}
export function parseLyricsfile(y) { try { return fromDoc(window.jsyaml.load(y)); } catch { return []; } }
export function parseAny(txt) {
  const s = String(txt || '').replace(/^\uFEFF/, '').trim();
  if (s[0] === '<' && /<tt[\s>]/.test(s)) return parseTtml(s);
  if (s[0] === '{') { try { return fromDoc(JSON.parse(s)); } catch { return []; } }
  const lrc = parseLrc(s); if (lrc.length) return lrc;
  return /^lines:/m.test(s) ? parseLyricsfile(s) : [];
}

// ---------- 没有逐字时间时的估计 ----------
// 中日韩一个字一格；英文一个单字一格，音节越多唱越久
export function splitWords(text) {
  const out = [];
  for (const m of String(text).matchAll(/([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af][\u3041\u3043\u3045\u3047\u3049\u3063\u3083\u3085\u3087\u30a1\u30a3\u30a5\u30a7\u30a9\u30c3\u30e3\u30e5\u30e7\u30fc]*[^\s\w\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]*|[^\s\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+)(\s*)/g)) {
    const w = m[1], n = CJK.test(w) ? 1 + 0.5 * Math.max(0, (w.match(/[\u3040-\u30ff]/g) || []).length - 1) : Math.max(1, (w.match(/[aeiouy]+/gi) || []).length) * 0.8 + 0.2;
    out.push({ text: w, sp: !!m[2], n });
  }
  return out;
}
// 补齐每一行：没有真逐字的，就用整首歌的平均唱速估计每个字；句尾有间奏时不会拖着慢慢填满
export function fillWords(lines) {
  const tok = lines.map((l) => (l.real ? null : splitWords(l.text)));
  const units = (ws) => ws.reduce((a, w) => a + w.n, 0);
  const rate = lines.map((l, i) => { const g = lines[i + 1]?.t - l.t; return tok[i]?.length && g > 0.3 && g < 12 ? g / units(tok[i]) : null; }).filter(Boolean);
  const pace = rate.length ? Math.max(0.12, Math.min(0.9, median(rate))) : 0.35;
  lines.forEach((l, i) => {
    const gap = Math.max(0.3, (lines[i + 1]?.t ?? l.t + 8) - l.t);
    if (!l.real) {
      const u = units(tok[i]), span = Math.min(gap * 0.94, u * pace * 1.35);
      let t = l.t;
      l.words = tok[i].map((w) => { const d = (w.n / u) * span, o = { t, end: t + d, text: w.text, sp: w.sp }; t += d; return o; });
      l.end = l.words.length ? t : l.t + gap;
    } else l.end = l.words[l.words.length - 1].end;
  });
  return lines;
}
