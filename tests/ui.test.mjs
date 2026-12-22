// UI de extremo a extremo: server falso + Vite + Chrome sin ventana. Se mide el pixel.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from './lib/harness.mjs';
import { findChrome, launch } from './lib/chrome.mjs';
import { makeZip, sineWav, bandsPng } from './lib/zipWriter.mjs';
import { decodePng } from './lib/png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const H1 = '1'.repeat(64), H2 = '2'.repeat(64), H3 = '3'.repeat(64), H4 = '4'.repeat(64);

const wd = (start, end, text) => ({ start, end, text });
// Token con forma de JWT (sub/exp): sin red la web entra con la sesion guardada
const TOK = `x.${Buffer.from(JSON.stringify({ sub: 'demo', exp: 4102444800 })).toString('base64url')}.y`;
const LYRICS = { language: 'es', segments: [
  { start: 0.5, end: 2, text: 'primera linea', words: [wd(0.5, 1, 'primera'), wd(1, 2, 'linea')] },
  { start: 2.5, end: 4, text: 'segunda linea', words: [wd(2.5, 3, 'segunda'), wd(3, 4, 'linea')] },
  { start: 12, end: 15, text: 'tercera tras pausa', words: [wd(12, 12.5, 'tercera'), wd(12.5, 13, 'tras'), wd(13, 15, 'pausa')] },
] };

// Voz falsa: el seno solo suena donde hay letra (como un stem de voces real; VocalActivity)
function voiceWav(spans) {
  const buf = sineWav(440, 20), sr = 48000;
  for (let i = 0; i < (buf.length - 44) / 4; i++) {
    if (!spans.some(([a, b]) => i >= a * sr && i < b * sr)) buf.writeInt32LE(0, 44 + i * 4);
  }
  return buf;
}

// Bateria falsa: 10 s a -20 dB y 10 s normales (secciones del pulso)
function sectionWav() {
  const buf = sineWav(60, 20);
  for (let i = 44; i < 44 + 10 * 48000 * 4; i += 2) buf.writeInt16LE(Math.round(buf.readInt16LE(i) * 0.1), i);
  return buf;
}

// Server falso: cuenta "demo"/"pw"; H1 lista, H2 con error, H3 en cola
async function fakeServer() {
  const zip = makeZip([
    { name: 'vocals.wav', data: voiceWav([[0.5, 2], [2.5, 4], [12, 15]]) }, { name: 'bass.wav', data: sineWav(110, 20) },
    { name: 'kick.wav', data: sectionWav() }, { name: 'metronome.wav', data: sineWav(1000, 20) },
    // 120 BPM: un beat cada 0.5 s, compas de 4 (downbeat cada 2 s)
    { name: 'beats.txt', data: Buffer.from(['120.0', ...Array.from({ length: 40 }, (_, i) => (0.5 + i * 0.5).toFixed(2))].join('\n')), deflate: true },
    { name: 'downbeats.txt', data: Buffer.from(Array.from({ length: 10 }, (_, i) => (0.5 + i * 2).toFixed(2)).join('\n')) },
    { name: 'chords.txt', data: Buffer.from('N 0.000\nC 0.500\nG 2.500\nAm 12.000\nA#maj7/G# 16.000\n') },
    // Portada magenta y azul: con colores de la cancion, el acento pasa a ser rojizo
    { name: 'artcover.png', data: bandsPng(64, 64, [[[200, 30, 120], 0.6], [[30, 40, 160], 0.4]]) },
  ]);
  const entry = (hash, title, state, created_at) => ({ hash, filename: `${title}.mp3`, title, artist: 'Prueba', cover_url: null, state, config: {}, created_at, updated_at: created_at });
  const pl = { list: [], calls: [] }; // playlists en memoria
  const del = { calls: [], queueGone: false, gone: false, busy: true }; // borrados
  const net = { down: false }; // server inalcanzable
  const ch = { v: null, body: null, gets: [] }; // acordes nuevos en el server (refreshChords)
  const up = { jobs: null, calls: [], zips: [], newReady: false, config: {}, lyr: { posts: [], polls: 0, ready: false } }; // subidas, reprocesos, letra
  const info = { version: '2.1.0', delay: 0 }; // /server/info (version y retraso de la respuesta)
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/login') return json(200, { token: TOK, user: 'demo', expires_at: '2099-01-01T00:00:00+00:00' });
    if (net.down) return req.socket.destroy(); // server caido: sin respuesta
    if (req.headers.authorization !== `Bearer ${TOK}`) return json(401, { detail: 'Not authenticated' });
    if (req.url === '/auth/refresh') return json(200, { token: TOK, user: 'demo', expires_at: '2099-01-01T00:00:00+00:00' });
    if (req.method === 'DELETE' && req.url === '/jobs/j') { del.calls.push('DELETE /jobs/j'); del.queueGone = true; return json(200, { job_id: 'j', state: 'cancelled' }); }
    if (req.method === 'DELETE' && req.url === `/library/${H2}`) {
      del.calls.push(`DELETE H2${del.busy ? ' 409' : ''}`);
      if (del.busy) { del.busy = false; return json(409, { detail: 'busy', code: 'job_running' }); }
      del.gone = true; return json(200, { hash: H2, deleted: true });
    }
    if (req.url === '/library') {
      const lib = [entry(H1, 'Cancion buena', 'ready', '2026-10-03'), entry(H2, 'Cancion rota', 'error', '2026-10-02'), entry(H3, 'Cancion en cola', del.queueGone ? 'cancelled' : 'processing', '2026-10-01')]
        .filter((x) => !(del.gone && x.hash === H2));
      if (up.newReady !== false) lib.push({ ...entry(H4, 'Subida', up.newReady === true ? 'ready' : 'processing', '2026-10-04'), config: up.config, ...(ch.v ? { updated_at: ch.v } : {}) });
      return json(200, lib);
    }
    if (req.url === '/jobs' && req.method === 'GET') {
      // Un job subido se ve en vuelo una vez y luego acaba
      const extra = up.jobs ? [up.jobs] : [];
      // up.hold: el job sigue en vuelo (la prueba mira la fila mientras procesa)
      if (up.jobs) { up.jobs = null; up.newReady = 'pending'; }
      else if (up.newReady === 'pending' && !up.hold) up.newReady = true;
      if (up.lyr.posts.length && !up.lyr.ready) extra.push({ job_id: 'jl', hash: H4, filename: 'x', state: 'running', position: 0 });
      return json(200, [...(del.queueGone ? [] : [{ job_id: 'j', hash: H3, filename: 'x', state: 'queued', position: 1 }]), ...extra]);
    }
    if (req.url === '/server/info' && info.delay) await new Promise((r) => setTimeout(r, info.delay));
    if (req.url === '/server/info') return json(200, { version: info.version, gpu: false, gpu_name: '', vram_total_mb: 0, vram_free_mb: 0, vram_min_mb: 4096, driver: '' });
    if (req.url === '/auth/avatar') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(bandsPng(32, 32, [[[240, 200, 40], 1]])); } // foto de perfil amarilla
    if (req.url === '/jobs' && req.method === 'POST') {
      const cfg = (body.match(/name="config_json"\r\n\r\n([^\r]*)/) || [])[1];
      up.calls.push({ type: req.headers['content-type'], cfg, name: (body.match(/filename="([^"]+)"/) || [])[1] });
      up.config = JSON.parse(cfg || '{}');
      up.jobs = { job_id: 'jnew', hash: H4, filename: 'x', state: 'queued', position: 2 };
      return json(200, { hash: H4, job_id: 'jnew', state: 'queued', cached: false });
    }
    if (req.url === `/library/${H1}/reprocess`) { up.calls.push({ reprocess: decodeURIComponent(body.replace(/\+/g, ' ')) }); return json(200, { hash: H1, job_id: 'jr', state: 'queued' }); }
    if (req.url.startsWith('/jobs/') && req.url !== '/jobs/jl') return json(200, { job_id: req.url.slice(6), hash: req.url.includes('jr') ? H1 : H4, state: 'done', position: null, error: '', error_code: '' });
    if (req.url === `/library/${H1}/lyrics`) return json(200, LYRICS);
    if (req.url === `/library/${H4}/lyrics` && req.method === 'POST') { up.lyr.posts.push(body); return json(200, { hash: H4, job_id: 'jl', state: 'queued' }); }
    if (req.url === `/library/${H4}/lyrics`) return up.lyr.ready ? json(200, LYRICS) : json(404, { detail: 'No lyrics', code: 'lyrics_missing' });
    if (req.url === '/jobs/jl') { if (++up.lyr.polls >= 2) up.lyr.ready = true; return json(200, { job_id: 'jl', hash: H4, state: up.lyr.ready ? 'done' : 'running', position: 0 }); }
    if (req.url.startsWith('/playlists')) {
      pl.calls.push(`${req.method} ${req.url}${body ? ' ' + body : ''}`);
      const m = req.url.match(/^\/playlists\/([0-9a-f]{12})$/), one = m && pl.list.find((x) => x.id === m[1]);
      if (req.url === '/playlists' && req.method === 'GET') return json(200, pl.list.map(({ songs, ...rest }) => rest));
      if (req.url === '/playlists' && req.method === 'POST') {
        const j = JSON.parse(body), p = { id: 'abcdef012345', title: j.title, songs: j.songs, count: j.songs.length, has_cover: false, created_at: 'c', updated_at: 'u1' };
        pl.list.push(p); return json(201, p);
      }
      if (one && req.method === 'GET') return json(200, one);
      if (one && req.method === 'DELETE') { pl.list = pl.list.filter((x) => x !== one); res.writeHead(204); return res.end(); }
      if (m) return json(404, { detail: 'Playlist not found' });
    }
    if (req.url.startsWith(`/library/${H4}/stems/chords`)) {
      ch.gets.push(req.url.split('/').pop());
      if (req.url.endsWith('/chords.txt') && ch.body) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(ch.body); }
      return json(404, { detail: 'Not found' });
    }
    if (req.url === `/library/${H4}/zip`) { up.zips.push(H4); res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length }); return res.end(zip); }
    if (req.url === `/library/${H1}/zip`) {
      up.zips.push(H1);
      // Lento a proposito: 5 trozos cada 300 ms, para ver la ola de descarga
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length });
      const n = 5, step = Math.ceil(zip.length / n);
      for (let i = 0; i < n; i++) { res.write(zip.subarray(i * step, (i + 1) * step)); await new Promise((r) => setTimeout(r, 300)); }
      return res.end();
    }
    json(404, { detail: 'nope' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, pl, up, del, ch, net, info, close: () => srv.close() };
}

// Contraste de cada elemento con texto propio dentro del dialogo abierto (fondo = colores apilados)
const DIALOG_CONTRAST = `(() => {
  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return [0, 0, 0, 0]; const v = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return [v[0], v[1], v[2], v[3] ?? 1]; };
  const over = (top, bot) => [0, 1, 2].map((i) => top[i] * top[3] + bot[i] * (1 - top[3])).concat(1);
  const bgOf = (el) => { const st = []; for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c[3] > 0) st.push(c); if (c[3] >= 1) break; } return st.reverse().reduce((a, c) => over(c, a), [0, 0, 0, 1]); };
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const out = [];
  for (const el of document.querySelectorAll('dialog[open] *')) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || !el.checkVisibility({ opacityProperty: true }) || el.closest(':disabled, [aria-disabled=true]')) continue;
    const st = getComputedStyle(el), bg = bgOf(el), r = ratio(over(parse(st.color), bg), bg);
    if (r < (parseFloat(st.fontSize) >= 18.66 ? 3 : 4.5)) out.push(el.className + ' ' + r.toFixed(2) + ' "' + el.textContent.trim().slice(0, 20) + '"');
  }
  return out;
})()`;

// Medidas dentro de la pagina: solapes, recortes, contraste calculado
const MEASURE = `(() => {
  const parse = (c) => {
    let m = c.match(/rgba?\\(([^)]+)\\)/);
    if (m) { const v = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return [v[0], v[1], v[2], v[3] ?? 1]; }
    m = c.match(/color\\(srgb ([^)]+)\\)/);
    if (m) { const v = m[1].split(/[ \\/]+/).filter(Boolean).map(Number); return [v[0] * 255, v[1] * 255, v[2] * 255, v[3] ?? 1]; }
    return [0, 0, 0, 0];
  };
  const over = (top, bot) => [0, 1, 2].map((i) => top[i] * top[3] + bot[i] * (1 - top[3])).concat(1);
  const bgOf = (el) => {
    const stack = [];
    for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c[3] > 0) stack.push(c); if (c[3] >= 1) break; }
    return stack.reverse().reduce((acc, c) => over(c, acc), [0, 0, 0, 1]);
  };
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const out = { contrast: [], overlap: [], clipped: [], measured: 0, hscroll: document.documentElement.scrollWidth > innerWidth, vscroll: document.documentElement.scrollHeight > innerHeight };
  const SEL = ['.fxpanel b', '.fxv', '.lr small', '.fxpanel .seg button', '.dr .tx b', '.dr .tx span', '.bar2 .t', '.flt', '.stem .nm', '.stem .val', '.solo', '.group', '.act small', '.act b',
    '.seek .meta span', '.seg2 button', '.top .t h2', '.top .t span', '.me .who span', '.me .out'];
  for (const s of SEL) for (const el of document.querySelectorAll(s)) {
    if (!el.getClientRects().length) continue;
    out.measured++;
    const st = getComputedStyle(el), fg = over(parse(st.color), bgOf(el));
    const r = ratio(fg, bgOf(el)), need = parseFloat(st.fontSize) >= 18.66 ? 3 : 4.5;
    if (r < need) out.contrast.push(s + ' ' + r.toFixed(2) + ' "' + el.textContent.trim().slice(0, 20) + '"');
  }
  const boxes = (sel) => [...document.querySelectorAll(sel)].map((e) => [sel + ':' + e.textContent.trim().slice(0, 12), e.getBoundingClientRect()]);
  const hit = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  for (const group of [['.pbar > .seek', '.btns > *', '.act'], ['.stem > *'], ['.seg2 button'], ['.mixwrap > .mix', '.fxpanel'], ['.fxpanel .seg button']]) {
    const bs = group.flatMap(boxes);
    for (let i = 0; i < bs.length; i++) for (let j = i + 1; j < bs.length; j++) {
      if (group[0] === '.stem > *' && bs[i][1].top !== bs[j][1].top) continue;
      if (hit(bs[i][1], bs[j][1])) out.overlap.push(bs[i][0] + ' x ' + bs[j][0]);
    }
  }
  for (const el of document.querySelectorAll('.act b, .act small, .seg2 button, .stem .nm, .seek .meta span')) {
    const r = el.getBoundingClientRect();
    if (r.right > innerWidth + 0.5 || el.scrollWidth > el.clientWidth + 1) out.clipped.push(el.textContent.trim().slice(0, 20));
  }
  return out;
})()`;

let ctx = null; // un solo navegador para todo el fichero
async function setup() {
  if (ctx) return ctx;
  if (!findChrome()) return { skip: 'skip — falta Chrome (fija CHROME_PATH)' };
  if (!fs.existsSync(path.join(ROOT, 'public/engine/fision_engine.wasm'))) return { skip: 'skip — falta public/engine: compila con `npm run engine`' };
  const api = await fakeServer();
  process.env.FISION_SERVER = api.url;
  const { createServer } = await import('vite');
  const port = 5300 + Math.floor(Math.random() * 500);
  const vite = await createServer({ root: ROOT, configFile: path.join(ROOT, 'vite.config.ts'), logLevel: 'silent', server: { port, strictPort: true } });
  await vite.listen();
  const page = await launch();
  ctx = { page, fake: api, url: `http://localhost:${port}/app/`, close: async () => { await page.close(); await vite.close(); api.close(); } };
  return ctx;
}

test('login, estados de la lista, descarga y apertura', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  try {
    await p.goto(c.url);
    await p.waitFor(`document.querySelector('.login form')`, 30000);
    // Como el login del panel: sin tarjeta ni titulo, logo centrado, etiquetas flotantes, boton pildora, idioma
    const lg = await p.eval(`(() => { const f = document.querySelector('.login form'), sub = !!f.querySelector('p.sub'), w = f.querySelector('.wm').getBoundingClientRect(), b = f.querySelector('.btn'), u = f.querySelector('.lf input'), l = f.querySelector('.lf label');
      const y0 = l.getBoundingClientRect().top; u.value = 'x'; return new Promise((r) => setTimeout(() => r({ sub, off: Math.abs((w.left + w.right) / 2 - innerWidth / 2), h1: !!f.querySelector('h1'), bg: getComputedStyle(f).backgroundColor,
        radius: parseFloat(getComputedStyle(b).borderRadius), up: getComputedStyle(b).textTransform, fl: l.getBoundingClientRect().top < y0 && getComputedStyle(l).fontSize === '12px', langs: f.querySelectorAll('select option').length }), 800)); })()`);
    expect(!lg.sub && lg.off <= 1 && !lg.h1 && lg.bg === 'rgba(0, 0, 0, 0)' && lg.radius >= 20 && lg.up === 'uppercase' && lg.fl && lg.langs === 11, `login: ${JSON.stringify(lg)}`);
    await p.eval(`(() => { const s = document.querySelector('.login select'); s.value = 'de'; s.dispatchEvent(new Event('change')); })()`);
    await p.waitFor(`document.documentElement.lang === 'de' && document.querySelector('.login .btn')?.textContent === 'Anmelden'`, 20000);
    await p.eval(`(() => { const s = document.querySelector('.login select'); s.value = ''; s.dispatchEvent(new Event('change')); })()`);
    await p.waitFor(`document.documentElement.lang !== 'de' && document.querySelector('.login form')`, 20000);
    // Tours ya vistos: el resto de pruebas no los quiere encima (los mira su propia prueba)
    await p.eval(`localStorage.setItem('fision.onboarding', JSON.stringify({ library: true, player: true }))`);
    await p.eval(`(()=>{const [u,w]=document.querySelectorAll('.login input');u.value='demo';w.value='pw';document.querySelector('.login form').requestSubmit();})()`);
    await p.waitFor(`document.querySelectorAll('.dr').length === 3`);
    const rows = await p.eval(`[...document.querySelectorAll('.dr')].map(r => [r.querySelector('b').textContent, !!r.querySelector('.spin'), !!r.querySelector('.bad'), r.classList.contains('cld')])`);
    expect(rows[0][0] === 'Cancion en cola' && rows[0][1], `en cola arriba con spinner: ${JSON.stringify(rows[0])}`);
    expect(rows.find((r) => r[0] === 'Cancion rota')[2], 'error marcado');
    const good = `[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena'))`;
    expect(await p.eval(`${good}.classList.contains('cld')`), 'buena empieza en la nube');
    // Centro sin cancion: nebulosa girando (color) y la marca en blanco en el medio
    await new Promise((r) => setTimeout(r, 600));
    const idle = await p.eval(`(() => {
      const n = document.querySelector('.main.idle .idleneb'), m = document.querySelector('.main.idle .idlemark');
      if (!n || !m) return null;
      const px = (c, f) => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let k = 0; for (let i = 0; i < d.length; i += 4) if (f(d[i], d[i + 1], d[i + 2], d[i + 3])) k++; return k / (d.length / 4); };
      if (!m.complete || !m.naturalWidth) return { loading: true };
      const mc = Object.assign(document.createElement('canvas'), { width: 128, height: 128 }); mc.getContext('2d').drawImage(m, 0, 0, 128, 128);
      const bar = document.querySelector('.pbar'), r = document.querySelector('.main.idle').getBoundingClientRect();
      return { color: px(n, (r, g, b, a) => a > 0 && Math.max(r, g, b) > 20), white: px(mc, (r, g, b, a) => a > 200 && r > 240 && g > 240 && b > 240),
        bar: !!bar, hint: !!document.querySelector('.main.idle .hint'), full: Math.abs(r.bottom - innerHeight) < 1 };
    })()`);
    // Foto de perfil del server en el pie (sobre la inicial), como el avatar de Android
    await p.waitFor(`document.querySelector('.me .av img.avimg')?.naturalWidth > 0`, 5000);
    expect(idle && idle.color > 0.3 && idle.white > 0.05 && !idle.bar && !idle.hint && idle.full, `centro sin cancion (logo, sin barra ni texto, alto completo): ${JSON.stringify(idle)}`);
    // Sin descargadas no hay filtro: solo el total (un hidden pisado por CSS lo dejaba visible)
    const bar = await p.eval(`(() => { const f = document.querySelector('.flt'), n = document.querySelector('.bar2 .count'); return { flt: f.getClientRects().length > 0, count: n.getClientRects().length > 0 }; })()`);
    expect(!bar.flt && bar.count, `cabecera sin descargadas: filtro ${bar.flt ? 'visible' : 'oculto'}, total ${bar.count ? 'visible' : 'oculto'}`);
    await p.eval(`${good}.click()`);
    // Ola sobre la portada mientras baja: canvas con pixeles pintados
    await p.waitFor(`${good}.querySelector('canvas.wave')`, 5000);
    await new Promise((r) => setTimeout(r, 400));
    const wave = await p.eval(`(() => { const c = ${good}.querySelector('canvas.wave'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n / (d.length / 4); })()`);
    expect(wave > 0.9, `ola sin pintar: ${(wave * 100).toFixed(0)} %`);
    await p.waitFor(`!${good}.classList.contains('cld')`, 20000);
    expect(!(await p.eval(`!!${good}.querySelector('canvas.wave')`)), 'la ola sigue tras descargar');
    await p.eval(`${good}.click()`);
    // Telon: canvas opaco con el nucleo blanco en el centro; luego se va
    await p.waitFor(`document.querySelector('canvas.curtain-c')`, 3000);
    await new Promise((r) => setTimeout(r, 300));
    const cur = await p.eval(`(() => { const c = document.querySelector('canvas.curtain-c'); const x = c.getContext('2d'); const W = c.width, H = c.height;
      const px = (fx, fy) => x.getImageData(Math.round(W * fx), Math.round(H * fy), 1, 1).data;
      const corner = px(0.05, 0.05); let white = 0; const R = 34 * devicePixelRatio;
      for (let a = 0; a < 64; a++) { const d = x.getImageData(Math.round(W / 2 + Math.cos(a / 64 * 2 * Math.PI) * R * 0.85), Math.round(H / 2 + Math.sin(a / 64 * 2 * Math.PI) * R * 0.85), 1, 1).data; if (d[0] > 200 && d[3] > 200) white++; }
      return { cornerA: corner[3], white }; })()`);
    expect(cur.cornerA === 255 && cur.white >= 3, `telon: alpha esquina ${cur.cornerA}, puntos blancos del arco ${cur.white}`);
    await p.waitFor(`!document.querySelector('canvas.curtain-c')`, 8000);
    await p.waitFor(`document.querySelectorAll('.stem').length === 3`, 20000);
    const names = await p.eval(`[...document.querySelectorAll('.stem .nm')].map(e => e.textContent).join()`);
    const tempo = await p.eval(`[...document.querySelectorAll('.act b')].map(b => b.textContent).join(' / ')`);
    expect(tempo.includes('120 BPM'), `BPM de beats.txt: ${tempo}`);
    expect(!(await p.eval(`!!document.querySelector('.main.idle')`)), 'el centro vacio sigue con cancion abierta');
    return `centro vacio ${(idle.color * 100).toFixed(0)} % color + marca ${(idle.white * 100).toFixed(0)} %, ola ${(wave * 100).toFixed(0)} % pintada, telon con arco (${cur.white}/64), stems: ${names}; ajustes: ${tempo}`;
  } catch (e) { await c.close(); ctx = { skip: 'skip — fallo previo' }; throw e; }
});

test('tocar en el lateral la cancion que suena no la vuelve a cargar', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`window.__pl = document.querySelector('.main').player`);
  const pos0 = await p.eval(`document.querySelector('.main').player.positionMs`);
  await p.eval(`[...document.querySelectorAll('.dr')].find((r) => r.textContent.includes('Cancion buena')).click()`);
  await new Promise((r) => setTimeout(r, 700));
  const st = await p.eval(`({ same: document.querySelector('.main').player === window.__pl, curtain: !!document.querySelector('canvas.curtain-c'), pos: document.querySelector('.main').player.positionMs })`);
  expect(st.same && !st.curtain && st.pos >= pos0, `recargada: ${JSON.stringify({ ...st, pos0 })}`);
  return 'sigue sonando sin recargar';
});

test('metronomo: encender y elegir 2x desde su desplegable', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const metro = `[...document.querySelectorAll('.act')].find(b => b.querySelector('small').textContent === 'Metronome' || b.querySelector('small').textContent === 'Metrónomo')`;
  const before = await p.eval(`${metro}.querySelector('b').textContent`);
  await p.eval(`${metro}.click()`);
  await p.waitFor(`document.querySelector('.pop .switch')`);
  await p.eval(`document.querySelector('.pop .switch').click()`);
  await p.eval(`[...document.querySelectorAll('.pop .seg button')].find(b => b.textContent === '2×').click()`);
  const after = await p.eval(`${metro}.querySelector('b').textContent`);
  const abHidden = await p.eval(`document.querySelectorAll('.pop .seg')[1].hidden`);
  // Balance: a la izquierda y doble clic = centro
  const pan = await p.eval(`(async () => { const s = document.querySelector('.pop .mpan'), pl = document.querySelector('.main').player;
    s.value = '-30'; s.dispatchEvent(new Event('input', { bubbles: true })); const a = [pl.metroPan, s.closest('.pop').textContent.includes('L 30')];
    s.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return [...a, pl.metroPan]; })()`);
  await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  expect(after === '2×' && before !== after && abHidden, `antes ${before}, despues ${after}, A/B oculto ${abHidden}`);
  expect(pan[0] === -30 && pan[1] && pan[2] === 0, `balance del metronomo: ${pan}`);
  return `${before} -> ${after}`;
});

test('sonido en downbeat: interruptor y sonido en el menu; baja el WAV y lo carga en el motor', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`document.querySelector('.top .ib').click()`);
  await p.waitFor(`document.querySelector('.menu-pop:not(.leaving) .dbpick')`);
  const hiddenOff = await p.eval(`document.querySelector('.menu-pop:not(.leaving) .dbpick').hidden`);
  await p.eval(`document.querySelectorAll('.menu-pop:not(.leaving) .switch')[1].click()`);
  await p.eval(`document.querySelector('.menu-pop:not(.leaving) .dbpick').click()`);
  const n = await p.eval(`document.querySelectorAll('.menu-pop:not(.leaving) .dblist button').length`);
  await p.eval(`document.querySelectorAll('.menu-pop:not(.leaving) .dblist button')[4].click()`); // stick
  await p.waitFor(`performance.getEntriesByType('resource').some((r) => r.name.endsWith('/dbclick_stick.wav'))`, 5000);
  const st = await p.eval(`({ on: document.querySelector('.main').player.downbeatOn, sub: document.querySelector('.menu-pop:not(.leaving) .dbpick small').textContent,
    saved: JSON.parse(localStorage.getItem('fision.settings')).downbeatType })`);
  await p.eval(`document.querySelectorAll('.menu-pop:not(.leaving) .switch')[1].click()`); // dejarlo apagado
  const off = await p.eval(`document.querySelector('.main').player.downbeatOn`);
  await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  expect(hiddenOff && n === 13 && st.on && st.saved === 4 && /Baqueta|Stick/.test(st.sub) && !off, JSON.stringify({ hiddenOff, n, ...st, off }));
  return `13 sonidos; ${st.sub} cargado; apagado de nuevo`;
});

test('letra: la linea activa sigue a la cancion y tocar una linea hace seek', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`document.querySelectorAll('.seg2 button')[0].click()`);
  await p.waitFor(`document.querySelectorAll('.lyrics .cl').length >= 4`, 10000);
  const kinds = await p.eval(`[...document.querySelectorAll('.lyrics .cl')].map(e => e.classList.contains('ins') ? 'i' : 't').join('')`);
  // Con la voz medida basta un hueco de 4 s: la cola 15-20 s tambien es instrumental (sin medida: ttit)
  expect(kinds === 'ttiti', `filas (texto/instrumental): ${kinds}`);
  // Seek a la tercera linea tocandola
  await p.eval(`document.querySelectorAll('.lyrics .cl')[3].click()`);
  // Se enciende al tocar (retencion), sin esperar a que el reloj llegue
  await p.waitFor(`document.querySelectorAll('.lyrics .cl')[3].classList.contains('now')`, 300);
  await p.waitFor(`document.querySelector('.seek .meta span').textContent === '00:12'`, 5000);
  const pos = await p.eval(`document.querySelector('.seek .meta span').textContent`);
  const nNow = await p.eval(`document.querySelectorAll('.lyrics .cl.now').length`);
  expect(pos === '00:12' && nNow === 1, `tras tocar: posicion ${pos}, activas ${nNow}`);
  // La pagina no crece con la letra: el transporte sigue dentro de la ventana
  const lay = await p.eval(`({ doc: document.documentElement.scrollHeight, vh: innerHeight, bar: document.querySelector('.pbar').getBoundingClientRect().bottom, scroller: document.querySelector('.lyrics').scrollHeight > document.querySelector('.lyrics').clientHeight })`);
  expect(lay.doc <= lay.vh && Math.round(lay.bar) <= lay.vh && lay.scroller, `pagina ${lay.doc}px en ventana ${lay.vh}px, transporte acaba en ${Math.round(lay.bar)}px, letra con scroll propio: ${lay.scroller}`);
  await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`); // volver a Mezcla para las medidas
  return `filas ${kinds}, seek a ${pos}`;
});

test('letra magnetica: cerca del centro se engancha y vuelve; lejos se desprende; un seek la engancha', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const playing = await p.eval(`/pau/i.test(document.querySelector('.pbar .play').getAttribute('aria-label'))`);
  if (playing) await p.eval(`document.querySelector('.pbar .play').click()`);
  await p.eval(`document.querySelectorAll('.seg2 button')[0].click()`);
  try {
    await p.waitFor(`document.querySelectorAll('.lyrics .cl').length >= 4`, 10000);
    await new Promise((r) => setTimeout(r, 600)); // fin de la transicion de vista
    await p.eval(`document.querySelectorAll('.lyrics .cl')[1].click()`);
    await new Promise((r) => setTimeout(r, 900));
    // Distancia (px) de la linea activa al centro del scroller
    const off = `(() => { const b = document.querySelector('.lyrics'), n = b.querySelector('.cl.now'); const r = n.getBoundingClientRect(), q = b.getBoundingClientRect();
      return Math.round((r.top + r.height / 2) - (q.top + q.height / 2)); })()`;
    const scrollBy = (dy) => p.eval(`(() => { const b = document.querySelector('.lyrics'); b.dispatchEvent(new WheelEvent('wheel', { deltaY: ${dy} })); b.scrollTop += ${dy}; })()`);
    const o0 = await p.eval(off);
    // Cerca (60 px): al soltar vuelve al centro
    await scrollBy(60);
    await new Promise((r) => setTimeout(r, 900));
    const near = await p.eval(off);
    // Lejos (todo abajo): se queda donde se dejo
    await scrollBy(4000);
    await new Promise((r) => setTimeout(r, 900));
    const far = await p.eval(off);
    const det = await p.eval(`document.querySelector('.lyrics').scrollTop`);
    // Un seek (+5 s) la engancha otra vez
    await p.eval(`[...document.querySelectorAll('.pbar button')].find((b) => /Adelante 5|Forward 5/.test(b.getAttribute('aria-label') || '')).click()`);
    await new Promise((r) => setTimeout(r, 1200));
    const back = await p.eval(off);
    // Ir a otra vista y volver: la letra sigue en la linea activa (antes volvia al principio hasta el cambio de linea)
    await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
    await new Promise((r) => setTimeout(r, 500));
    await p.eval(`document.querySelectorAll('.seg2 button')[0].click()`);
    await new Promise((r) => setTimeout(r, 700));
    const again = await p.eval(off);
    expect(Math.abs(again) < 30, `al volver a la letra: ${again} px del centro`);
    // Modo karaoke: rotulo e interruptor sin pisarse; al activarlo (en pausa) la linea activa pasa ya a karaoke
    const kar = await p.eval(`(() => { const l = document.querySelector('.lyopts .lykar'), sw = l.querySelector('.switch'), r = document.createRange();
      r.selectNodeContents(l.firstChild); const a = r.getBoundingClientRect(), b = sw.getBoundingClientRect();
      return { gap: Math.round(b.left - a.right), mid: Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) }; })()`);
    expect(kar.gap >= 6 && kar.mid < 4, `rotulo e interruptor de karaoke: ${JSON.stringify(kar)}`);
    await p.eval(`document.querySelectorAll('.lyrics .cl')[0].click()`); // una linea con texto (la nota instrumental va siempre en blanco)
    await new Promise((r) => setTimeout(r, 300));
    await p.eval(`document.querySelector('.lyopts .lykar .switch').click()`);
    await new Promise((r) => setTimeout(r, 500)); // fin de la transicion de color
    const kon = await p.eval(`(() => { const n = document.querySelector('.lyrics .cl.now'); return { kar: document.querySelector('.lyrics').classList.contains('kar'), color: getComputedStyle(n).color }; })()`);
    await p.eval(`document.querySelector('.lyopts .lykar .switch').click()`);
    expect(kon.kar && /0\.55\)/.test(kon.color), `karaoke al activarlo: ${JSON.stringify(kon)}`);
    expect(Math.abs(o0) < 30 && Math.abs(near) < 30, `cerca: ${o0} -> ${near} px del centro`);
    expect(Math.abs(far) > 150 && det > 0, `lejos no vuelve: ${far} px`);
    expect(Math.abs(back) < 30, `tras el seek: ${back} px`);
    return `cerca vuelve (${near} px), lejos se queda (${far} px), seek engancha (${back} px)`;
  } finally {
    await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
    if (playing) await p.eval(`document.querySelector('.pbar .play').click()`);
  }
});

test('acordes: tira por beat, sin ahora/luego; acordes sobre la letra con su boton', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`document.querySelectorAll('.seg2 button')[1].click()`);
  await p.waitFor(`document.querySelectorAll('.strip .c').length === 40`, 5000);
  const bars = await p.eval(`document.querySelectorAll('.strip .bar').length`);
  await p.eval(`document.querySelectorAll('.strip .c')[24].click()`); // 12.5 s, suena Am
  await p.waitFor(`document.querySelector('.strip .c.now') === document.querySelectorAll('.strip .c')[24]`, 5000);
  const nowNext = await p.eval(`!!document.querySelector('.now-ch')`);
  expect(bars === 9 && !nowNext, `barras ${bars}, ahora/luego ${nowNext}`);
  // Letra: acordes ocultos por defecto; el boton (solo con acordes) los enciende por cancion
  await p.eval(`document.querySelectorAll('.seg2 button')[0].click()`);
  await p.waitFor(`document.querySelector('.lyopts .lychb')`, 5000);
  const off = await p.eval(`({ btn: !document.querySelector('.lychb').hidden, pressed: document.querySelector('.lychb').getAttribute('aria-pressed'),
    vis: [...document.querySelectorAll('.lyrics .lc')].some((e) => +getComputedStyle(e).opacity > 0.05) })`);
  expect(off.btn && off.pressed === 'false' && !off.vis, `apagado por defecto: ${JSON.stringify(off)}`);
  await p.eval(`document.querySelector('.lychb').click()`);
  await new Promise((r) => setTimeout(r, 600));
  // G (2.5 s) justo encima de "segunda" (2.5-3.0); el nombre no tapa la palabra
  const over = await p.eval(`(() => {
    const out = [];
    for (const line of document.querySelectorAll('.lyrics .cl:not(.ins)')) {
      const ws = [...line.querySelectorAll('.wd')];
      for (const c of line.querySelectorAll('.lc')) {
        const cr = c.getBoundingClientRect();
        const w = ws.find((x) => { const r = x.getBoundingClientRect(); return Math.abs(r.left - cr.left) < 3 && cr.bottom <= r.top + 6 && r.top - cr.bottom < 14; });
        out.push(c.textContent + '>' + (w ? w.textContent : '?'));
      }
    }
    return out.join(' ');
  })()`);
  const saved = await p.eval(`document.querySelector('.main').player.chordsOnLyrics`);
  expect(over.includes('G>segunda') && !over.includes('?') && saved, `acordes sobre palabras: ${over}, guardado ${saved}`);
  await p.eval(`document.querySelector('.lychb').click()`); // apagado otra vez
  await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
  return `sin ahora/luego; ${over}`;
});

test('diagramas: guitarra pintada, vocabulario, piano sin zonas, clic = seek y se recuerda', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`document.querySelectorAll('.seg2 button')[1].click()`);
  await p.eval(`document.querySelectorAll('.cdsel .seg')[0].querySelectorAll('button')[1].click()`); // guitarra
  // Blanco del diagrama actual: con forma (dedos) pinta mucho mas que la rejilla vacia
  const lit = `(() => { const cv = document.querySelector('.cdcard.cur canvas'); const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 200) n++; return n; })()`;
  await p.waitFor(`${lit} > 2000`, 8000);
  const g = await p.eval(lit);
  const vocab = await p.eval(`[...document.querySelectorAll('.cdmini b')].map((b) => b.textContent).join(',')`);
  expect(vocab === 'C,G,Am,A#maj7/G#', `vocabulario: ${vocab}`);
  const zoneShown = (await p.eval(`getComputedStyle(document.querySelectorAll('.cdsel .seg')[1]).visibility`)) === 'visible';
  // Piano: teclas con nombre, sin selector de zona
  await p.eval(`document.querySelectorAll('.cdsel .seg')[0].querySelectorAll('button')[0].click()`);
  await new Promise((r) => setTimeout(r, 200));
  const pianoZone = await p.eval(`getComputedStyle(document.querySelectorAll('.cdsel .seg')[1]).visibility`);
  const pianoLit = await p.eval(lit);
  expect(zoneShown && pianoZone === 'hidden' && pianoLit > 300, `zona con guitarra ${zoneShown}, con piano ${pianoZone}; piano ${pianoLit} px`);
  // Clic en Am del vocabulario: la cancion salta a su beat (12 s) y Am pasa a actual
  // Sin parpadeo: el vocabulario no se rehace al cambiar de acorde (mismos nodos, dibujo intacto); solo cambia el marcado
  await p.eval(`window.__minis = [...document.querySelectorAll('.cdmini')]`);
  await p.eval(`[...document.querySelectorAll('.cdmini')].find((b) => b.textContent.startsWith('Am')).click()`);
  await p.waitFor(`document.querySelector('.cdcard.cur .cdname b')?.textContent === 'Am'`, 4000);
  const keep = await p.eval(`(() => { const now = [...document.querySelectorAll('.cdmini')], on = now.find((b) => b.classList.contains('on'));
    const cv = on.querySelector('canvas'), d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 200) n++;
    return { same: now.length === window.__minis.length && now.every((b, i) => b === window.__minis[i]), on: on.textContent, px: n }; })()`);
  expect(keep.same && keep.on === 'Am' && keep.px > 50, `vocabulario al cambiar de acorde: ${JSON.stringify(keep)}`);
  const pref = await p.eval(`localStorage.getItem('fision.chordInstrument')`);
  await p.eval(`document.querySelectorAll('.cdsel .seg')[0].querySelectorAll('button')[1].click()`);
  await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
  expect(pref === 'piano', `instrumento guardado: ${pref}`);
  return `guitarra ${g} px blancos, vocabulario ${vocab}, piano ${pianoLit} px, seek a Am`;
});

test('tira: arrastrar con el raton explora sin seek; al soltar se ajusta y el iman vuelve; clic = seek', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const playing = await p.eval(`/pau/i.test(document.querySelector('.pbar .play').getAttribute('aria-label'))`);
  if (playing) await p.eval(`document.querySelector('.pbar .play').click()`);
  await p.eval(`document.querySelectorAll('.seg2 button')[1].click()`);
  try {
    await p.waitFor(`document.querySelectorAll('.strip .c').length === 40`, 5000);
    await p.eval(`document.querySelectorAll('.strip .c')[4].click()`); // 2.5 s
    await p.waitFor(`document.querySelector('.strip .c.now') === document.querySelectorAll('.strip .c')[4]`, 5000);
    await new Promise((r) => setTimeout(r, 400));
    const st = `(() => { const s = document.querySelector('.strip'), n = s.querySelector('.c.now'); return { x: n.getBoundingClientRect().left - s.getBoundingClientRect().left, w: s.clientWidth,
      pos: document.querySelector('.seek .meta span').textContent, now: [...s.querySelectorAll('.c')].indexOf(n) }; })()`;
    const s0 = await p.eval(st);
    const box = await p.eval(`(() => { const r = document.querySelector('.strip').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const mouse = (type, x) => p.send('Input.dispatchMouseEvent', { type, x, y: box.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    // Arrastre lento de 560 px a la izquierda (~8 celdas): sin seek, la tira se mueve
    await mouse('mousePressed', box.x);
    for (let k = 1; k <= 14; k++) { await mouse('mouseMoved', box.x - 40 * k); await new Promise((r) => setTimeout(r, 16)); }
    await new Promise((r) => setTimeout(r, 120));
    await mouse('mouseReleased', box.x - 560);
    await new Promise((r) => setTimeout(r, 450));
    const s1 = await p.eval(st);
    const snapped = await p.eval(`(() => { const s = document.querySelector('.strip'), sl = s.getBoundingClientRect().left + s.clientWidth / 3;
      return Math.min(...[...s.querySelectorAll('.c')].map((c) => Math.abs(c.getBoundingClientRect().left - sl))); })()`);
    expect(s1.pos === s0.pos && s1.now === s0.now, `el arrastre hizo seek: ${s0.pos} -> ${s1.pos}`);
    expect(s0.x - s1.x > 400 && snapped < 2, `explorando: ${s0.x.toFixed(0)} -> ${s1.x.toFixed(0)} px, ajuste ${snapped.toFixed(1)} px`);
    // Iman: lejos (8 celdas) espera 1.5 s + 100 ms/celda y vuelve al beat actual
    await p.waitFor(`(() => { const s = document.querySelector('.strip'), n = s.querySelector('.c.now'); return Math.abs(n.getBoundingClientRect().left - s.getBoundingClientRect().left - ${s0.x}) < 2; })()`, 4500);
    // Clic tras explorar con la rueda: seek
    await p.eval(`document.querySelector('.strip').dispatchEvent(new WheelEvent('wheel', { deltaY: 200, cancelable: true }))`);
    await p.eval(`document.querySelectorAll('.strip .c')[24].click()`);
    await p.waitFor(`document.querySelector('.strip .c.now') === document.querySelectorAll('.strip .c')[24]`, 5000);
    return `arrastre ${Math.round(s0.x - s1.x)} px sin seek, ajustado a celda, iman de vuelta; clic = seek`;
  } finally {
    await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
    if (playing) await p.eval(`document.querySelector('.pbar .play').click()`);
  }
});

test('cuadricula: sustituye a tira y diagramas, 2 compases por fila, clic = seek, sigue la cancion y vuelve tras explorar', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  // En pausa: la cancion falsa dura 20 s y acabaria durante las esperas
  const playing = await p.eval(`document.querySelector('.pbar .play').getAttribute('aria-label') !== ${JSON.stringify('Reproducir')} && /pau/i.test(document.querySelector('.pbar .play').getAttribute('aria-label'))`);
  if (playing) await p.eval(`document.querySelector('.pbar .play').click()`);
  await p.eval(`document.querySelectorAll('.seg2 button')[1].click()`);
  await p.eval(`document.querySelectorAll('.chpill button')[1].click()`);
  try {
  await p.waitFor(`document.querySelectorAll('.cgrid .g').length === 40`, 5000);
  const lay = await p.eval(`(() => {
    const g = [...document.querySelectorAll('.cgrid .g')], r = (e) => e.getBoundingClientRect();
    const row0 = g.filter((e) => Math.abs(r(e).top - r(g[0]).top) < 2).length;
    return { strip: !!document.querySelector('.view .strip'), diag: !!document.querySelector('.view .cdg'), row0, b2: g[4].classList.contains('b2'),
      gapBar: Math.round(r(g[4]).left - r(g[3]).right), gapBeat: Math.round(r(g[1]).left - r(g[0]).right), square: Math.abs(r(g[0]).width - r(g[0]).height) < 1.5 };
  })()`);
  expect(!lay.strip && !lay.diag && lay.row0 === 8 && lay.b2 && lay.gapBar > lay.gapBeat && lay.square, `maqueta: ${JSON.stringify(lay)}`);
  // Clic en la casilla 25 (12.5 s, Am) = seek; la fila actual queda al ~30 % del alto
  await p.eval(`document.querySelectorAll('.cgrid .g')[25].click()`);
  try { await p.waitFor(`document.querySelector('.cgrid .g.now') === document.querySelectorAll('.cgrid .g')[25]`, 5000); }
  catch { throw new Error(await p.eval(`JSON.stringify({ now: [...document.querySelectorAll('.cgrid .g')].indexOf(document.querySelector('.cgrid .g.now')), pos: document.querySelector('.seek .meta span').textContent, play: document.querySelector('.pbar .play').getAttribute('aria-label'), playing: ${playing} })`)); }
  const at = () => p.eval(`(() => { const g = document.querySelector('.cgrid'), n = g.querySelector('.g.now'); return (n.getBoundingClientRect().top - g.getBoundingClientRect().top) / g.clientHeight; })()`);
  await new Promise((r) => setTimeout(r, 900));
  const followed = await at();
  expect(followed > 0.2 && followed < 0.4, `fila actual al ${(followed * 100).toFixed(0)} % del alto`);
  // Explorar (rueda) la separa; al soltar, el iman la devuelve
  await p.eval(`(() => { const g = document.querySelector('.cgrid'); g.dispatchEvent(new WheelEvent('wheel', { deltaY: 600 })); g.scrollTop = g.scrollHeight; })()`);
  await new Promise((r) => setTimeout(r, 300));
  const away = await at();
  await p.waitFor(`(() => { const g = document.querySelector('.cgrid'), n = g.querySelector('.g.now'); const k = (n.getBoundingClientRect().top - g.getBoundingClientRect().top) / g.clientHeight; return k > 0.2 && k < 0.4; })()`, 6000);
  // Se recuerda
  const pref = await p.eval(`localStorage.getItem('fision.chordView')`);
  expect(pref === '1', `preferencia ${pref}`);
    return `8 por fila, seek a Am, fila al ${(followed * 100).toFixed(0)} %, explorando ${(away * 100).toFixed(0)} % -> vuelve`;
  } finally {
    // Se deja en Diagramas y sonando, como estaba, para el resto
    await p.eval(`document.querySelectorAll('.chpill button')[0]?.click()`);
    await p.waitFor(`document.querySelector('.view .strip') && document.querySelector('.view .cdg')`, 3000);
    await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
    if (playing) await p.eval(`document.querySelector('.pbar .play').click()`);
  }
});

test('fondo animado: apagado por defecto; encendido pinta color y no tapa clics', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const state = `(() => { const n = document.querySelector('canvas.nebula'); const d = n.getContext('2d').getImageData(0, 0, n.width, n.height).data;
    let lit = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 30) lit++;
    return { op: +getComputedStyle(n).opacity, lit: lit / (d.length / 4), top: document.elementFromPoint(innerWidth - 200, innerHeight / 2)?.tagName }; })()`;
  const off = await p.eval(state);
  expect(off.op === 0, `apagado por defecto: opacidad ${off.op}`);
  await p.eval(`document.querySelector('.top .ib').click()`);
  await p.waitFor(`document.querySelector('.menu-pop:not(.leaving) .switch')`);
  await p.eval(`document.querySelector('.menu-pop:not(.leaving) .switch').click()`);
  await new Promise((r) => setTimeout(r, 900));
  const on = await p.eval(state);
  await p.eval(`document.querySelector('.menu-pop:not(.leaving) .switch').click()`); // dejarlo como estaba
  await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  expect(on.op === 1 && on.lit > 0.1, `encendido: opacidad ${on.op}, pixeles con color ${(on.lit * 100).toFixed(0)} %`);
  expect(on.top !== 'CANVAS', `el canvas tapa la UI: ${on.top}`);
  return `encendido: ${(on.lit * 100).toFixed(0)} % de pixeles con color`;
});

test('suena: la posicion avanza', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const t0 = await c.page.eval(`document.querySelector('.seek .meta span').textContent`);
  await new Promise((r) => setTimeout(r, 2500));
  const t1 = await c.page.eval(`document.querySelector('.seek .meta span').textContent`);
  expect(t1 !== t0 && t1 !== '00:00', `posicion ${t0} -> ${t1}`);
  return `${t0} -> ${t1}`;
});

for (const [w, hgt] of [[1440, 900], [1280, 800]]) {
  test(`sin solapes, recortes ni contraste bajo a ${w}x${hgt}`, async () => {
    const c = await setup(); if (c.skip) return c.skip;
    await c.page.size(w, hgt);
    await new Promise((r) => setTimeout(r, 300));
    const m = await c.page.eval(MEASURE);
    const acts = await c.page.eval(`document.querySelectorAll('.act').length`), stems = await c.page.eval(`document.querySelectorAll('.stem').length`);
    expect(acts === 4 && stems === 3 && m.measured > 30, `nada que medir: ${acts} ajustes, ${stems} stems, ${m.measured} textos (¿no se abrio la cancion?)`);
    expect(!m.hscroll && !m.vscroll, `scroll en la pagina: horizontal ${m.hscroll}, vertical ${m.vscroll}`);
    expect(!m.overlap.length, `solapes: ${m.overlap.join('; ')}`);
    expect(!m.clipped.length, `recortados: ${m.clipped.join('; ')}`);
    expect(!m.contrast.length, `contraste < minimo: ${m.contrast.join('; ')}`);
    return `${m.measured} textos medidos`;
  });
}

// Contraste sobre el fondo animado: el fondo se mide en el pixel (captura sin textos), no en el CSS.
// Peor caso: pulso al maximo y 16 instantes de las orbitas; 4 acentos y colores de portada.
// Minimo 3:1 en el peor instante (JP, 2026-11-08: nebulosa mas visible; antes 4.5:1 y casi no se veia).
const NEBULA_MIN = 3;
test('contraste con el fondo animado encendido: textos sobre la nebulosa en su peor instante', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.size(1280, 800);
  await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`); // vista Mezcla
  await p.eval(`document.querySelector('.top .ib').click()`);
  await p.waitFor(`document.querySelector('.menu-pop:not(.leaving) .switch')`);
  await p.eval(`document.querySelector('.menu-pop:not(.leaving) .switch').click()`);
  await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await new Promise((r) => setTimeout(r, 700));
  const SEL = ['.fxpanel b', '.fxv', '.lr small', '.fxpanel .seg button', '.bar2 .t', '.stem .nm', '.stem .val', '.solo', '.group', '.act small', '.act b',
    '.seek .meta span', '.seg2 button', '.top .t h2', '.top .t span'];
  // Textos a medir: color, tamano y caja del texto (rango), solo los que caen sobre la nebulosa
  const items = await p.eval(`(() => { const out = [];
    for (const s of ${JSON.stringify(SEL)}) for (const el of document.querySelectorAll(s)) {
      if (!el.closest('.main, .pbar') || !el.getClientRects().length || !el.textContent.trim()) continue;
      const rg = document.createRange(); rg.selectNodeContents(el); const r = rg.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const st = getComputedStyle(el);
      out.push({ s, txt: el.textContent.trim().slice(0, 16), color: st.color, big: parseFloat(st.fontSize) >= 18.66, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
    } return out; })()`);
  const parse = (s) => { const v = s.match(/[\d.]+/g).map(Number); return s.startsWith('color(') ? [v[0] * 255, v[1] * 255, v[2] * 255, v[3] ?? 1] : [v[0], v[1], v[2], v[3] ?? 1]; };
  const lum = (r, g, b) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const fgs = items.map((it) => parse(it.color));
  const hide = `(() => { const st = document.createElement('style'); st.id = 'nocolor';
    st.textContent = '* { color: transparent !important; text-shadow: none !important; caret-color: transparent !important } svg, img, input, canvas:not(.nebula) { visibility: hidden !important }';
    document.head.append(st); })()`;
  const worst = new Map(); // texto -> peor contraste visto
  const perPal = {};        // paleta -> textos por debajo del minimo
  const scenario = async (name) => {
    for (let k = 0; k < 16; k++) {
      await p.eval(`(() => { const n = document.querySelector('canvas.nebula').nebula; cancelAnimationFrame(n.raf); n.pulse = 1; n.orbitK = 1; n.draw(${k * 7.3}); })()`);
      const png = decodePng(Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
      items.forEach((it, i) => {
        const [fr, fg, fb, fa] = fgs[i], rs = [];
        for (let y = it.y; y < it.y + it.h; y++) for (let x = it.x; x < it.x + it.w; x++) {
          const o = (y * png.width + x) * 4, r = png.data[o], g = png.data[o + 1], b = png.data[o + 2];
          rs.push(ratio(lum(fr * fa + r * (1 - fa), fg * fa + g * (1 - fa), fb * fa + b * (1 - fa)), lum(r, g, b)));
        }
        rs.sort((a, b) => a - b);
        const v = rs[Math.floor(rs.length * 0.05)]; // el 5 % peor del fondo (bordes finos fuera)
        const key = `${it.s} "${it.txt}"`;
        if (!worst.has(key) || v < worst.get(key).v) worst.set(key, { v, need: NEBULA_MIN, where: name });
        if (v < NEBULA_MIN) (perPal[name] ??= new Set()).add(key);
      });
    }
  };
  const settingsDo = async (js) => {
    await p.eval(`document.querySelector('.me .gear').click()`);
    await p.waitFor(`document.querySelector('dialog.settings[open]')`);
    await p.eval(js);
    await p.eval(`document.querySelector('dialog.settings').close()`);
    await new Promise((r) => setTimeout(r, 200));
  };
  const songSw = `[...document.querySelectorAll('dialog.settings .srow')].find(r => /cover|portada|canción|song/i.test(r.textContent)).querySelector('.switch')`;
  try {
    await p.eval(hide);
    for (let a = 0; a < 4; a++) {
      await p.eval(`document.getElementById('nocolor').remove()`);
      await settingsDo(`document.querySelectorAll('dialog.settings .acc')[${a}].click()`);
      await p.eval(hide);
      await scenario(`acento ${a}`);
    }
    await p.eval(`document.getElementById('nocolor').remove()`);
    await settingsDo(`${songSw}.click()`);
    await new Promise((r) => setTimeout(r, 800));
    // con colores de portada cambian los colores de texto de acento: se releen
    const colors = await p.eval(`(() => { const out = []; for (const s of ${JSON.stringify(SEL)}) for (const el of document.querySelectorAll(s)) {
      if (!el.closest('.main, .pbar') || !el.getClientRects().length || !el.textContent.trim()) continue;
      const rg = document.createRange(); rg.selectNodeContents(el); const r = rg.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
      out.push(getComputedStyle(el).color); } return out; })()`);
    colors.forEach((col, i) => { if (fgs[i]) fgs[i] = parse(col); });
    await p.eval(hide);
    await scenario('portada');
  } finally {
    await p.eval(`document.getElementById('nocolor')?.remove()`);
    await settingsDo(`if (${songSw}.getAttribute('aria-checked') === 'true') ${songSw}.click(); document.querySelectorAll('dialog.settings .acc')[0].click()`);
    await p.eval(`document.querySelector('.top .ib').click()`);
    await p.waitFor(`document.querySelector('.menu-pop:not(.leaving) .switch')`);
    await p.eval(`document.querySelector('.menu-pop:not(.leaving) .switch').click()`); // fondo animado apagado otra vez
    await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  }
  const bad = [...worst].filter(([, w]) => w.v < w.need).map(([k, w]) => `${k} ${w.v.toFixed(2)} (${w.where})`);
  const min = [...worst].sort((a, b) => a[1].v - b[1].v).slice(0, 3).map(([k, w]) => `${k} ${w.v.toFixed(2)}`);
  expect(items.length > 30, `pocos textos: ${items.length}`);
  expect(!bad.length, `contraste < minimo sobre la nebulosa: ${bad.join('; ')} | por paleta: ${Object.entries(perPal).map(([k, v]) => `${k} ${v.size}`).join(', ')}`);
  return `${items.length} textos x 16 instantes x 5 paletas; peores: ${min.join(', ')}`;
});

test('ajustes: dialogo medible, cifrado latino y colores de portada', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`document.querySelectorAll('.seg2 button')[1].click()`); // vista Acordes
  await p.eval(`document.querySelector('.me .gear').click()`);
  await p.waitFor(`document.querySelector('dialog.settings[open]')`);
  const box = await p.eval(`(() => { const d = document.querySelector('dialog.settings').getBoundingClientRect(); return [d.top >= 0, d.bottom <= innerHeight, d.right <= innerWidth]; })()`);
  expect(box.every(Boolean), `dialogo fuera de la ventana: ${box}`);
  // Solapes de filas y contraste dentro del dialogo
  const bad = await p.eval(`(() => { const out = []; for (const r of document.querySelectorAll('dialog.settings .srow')) {
      const kids = [...r.children].map(k => k.getBoundingClientRect());
      const [x, y] = kids; if (kids.length === 2 && x.left < y.right - 0.5 && y.left < x.right - 0.5 && x.top < y.bottom - 0.5 && y.top < x.bottom - 0.5) out.push(r.textContent.slice(0, 30)); } return out; })()`);
  expect(!bad.length, `filas con solape: ${bad.join(' | ')}`);
  const clipped = await p.eval(`(() => { const d = document.querySelector('dialog.settings').getBoundingClientRect(); const out = [];
    for (const el of document.querySelectorAll('dialog.settings .seg, dialog.settings .seg button, dialog.settings .srow > *')) {
      const r = el.getBoundingClientRect();
      if (el.scrollWidth > el.clientWidth + 1 || r.right > d.right + 0.5) out.push(el.textContent.trim().slice(0, 24)); } return out; })()`);
  expect(!clipped.length, `recortado en ajustes: ${clipped.join(' | ')}`);
  const latin = `[...document.querySelectorAll('dialog.settings .seg button')].find(b => /Latin|Latino/.test(b.textContent))`;
  await p.eval(`${latin}.click()`);
  await p.waitFor(`[...document.querySelectorAll('.strip .c')].some(e => e.textContent === 'Lam')`, 3000);
  await p.eval(`[...document.querySelectorAll('dialog.settings .seg button')].find(b => /American|Americano/.test(b.textContent)).click()`);
  const root = await p.eval(`getComputedStyle(document.querySelector('.main')).getPropertyValue('--accent').trim()`);
  const songSw = `[...document.querySelectorAll('dialog.settings .srow')].find(r => /cover|portada|canción|song/i.test(r.textContent)).querySelector('.switch')`;
  await p.eval(`${songSw}.click()`);
  await p.waitFor(`getComputedStyle(document.querySelector('.main')).getPropertyValue('--accent').trim() !== ${JSON.stringify(root)}`, 5000);
  const song = await p.eval(`getComputedStyle(document.querySelector('.main')).getPropertyValue('--accent').trim()`);
  const side = await p.eval(`getComputedStyle(document.querySelector('.pane')).getPropertyValue('--accent').trim()`);
  await p.eval(`${songSw}.click()`); // dejarlo apagado
  await p.waitFor(`getComputedStyle(document.querySelector('.main')).getPropertyValue('--accent').trim() === ${JSON.stringify(root)}`, 3000);
  await p.eval(`document.querySelector('dialog.settings').close()`);
  await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
  expect(/^rgb/.test(song) && side === root, `acento cancion ${song}, lateral ${side} (debe seguir ${root})`);
  return `acento ${root} -> ${song} (lateral sin cambio)`;
});

test('FX: el nombre abre el panel; el filtro se aplica, se rotula y se quita', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`[...document.querySelectorAll('.stem .nm')].find(b => /Voz|Vocals/.test(b.textContent)).click()`);
  await p.waitFor(`/Voz|Vocals/.test(document.querySelector('.fxtop b')?.textContent)`, 3000);
  await p.eval(`(() => { const r = document.querySelector('.fxpanel input[aria-label="Filtro"], .fxpanel input[aria-label="Filter"]'); r.value = '-60'; r.dispatchEvent(new Event('input')); })()`);
  const label = await p.eval(`document.querySelectorAll('.fxpanel .fxv')[1].textContent`);
  const marked = await p.eval(`document.querySelector('.stem.sel').classList.contains('fx')`);
  await p.eval(`document.querySelector('.fxpanel .btn.ghost').click()`); // Quitar FX
  const cleared = await p.eval(`!document.querySelector('.stem.fx')`);
  expect(/(Paso bajo|Low-pass|Low pass).*Hz/i.test(label) && marked && cleared, `rotulo "${label}", fila marcada ${marked}, quitar FX ${cleared}`);
  return label;
});

test('la mezcla de la cancion sobrevive a recargar la pagina', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const bass = `[...document.querySelectorAll('.stem')].find(r => r.querySelector('.nm').textContent === 'Bajo' || r.querySelector('.nm').textContent === 'Bass')`;
  await p.eval(`(() => { const r = ${bass}.querySelector('input'); r.value = '40'; r.dispatchEvent(new Event('input')); })()`);
  await new Promise((r) => setTimeout(r, 700)); // guardado diferido 400 ms
  await p.goto(c.url);
  await p.waitFor(`document.querySelectorAll('.dr').length === 3`, 20000);
  await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
  await p.waitFor(`document.querySelectorAll('.stem').length === 3`, 20000);
  const v = await p.eval(`${bass}.querySelector('.val').textContent`);
  expect(v === '40', `bajo tras recargar: ${v}`);
  return `bajo = ${v} tras recargar`;
});

test('3D: escena pintada, luces con el interruptor, arrastre, omni, mute, baile y reset', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`[...document.querySelectorAll('.seg2 button')][3].click()`);
  expect(await p.eval(`!!document.querySelector('.d3load canvas.d3spin')`), 'la vista 3D no carga con el spinner de la marca');
  await p.waitFor(`document.querySelector('.d3 canvas') && !document.querySelector('.d3 .d3load')`, 20000);
    // Leyenda: en el dialogo de info, no sobre la vista (audio3d_info_dialog)
    await p.eval(`document.querySelector('.d3 .d3i').click()`);
    await p.waitFor(`document.querySelector('dialog.info3d')`, 3000);
    const info = await p.eval(`({ over: !!document.querySelector('.d3 .d3legend'), lines: [...document.querySelectorAll('dialog.info3d .i3lg li')].map((l) => l.textContent), bold: [...document.querySelectorAll('dialog.info3d .i3lg li')].every((l) => l.querySelector('b')?.textContent), body: document.querySelector('dialog.info3d p').textContent, sep: !!document.querySelector('dialog.info3d hr') })`);
    expect(!info.over && info.lines.length === 6 && info.bold && info.sep && info.body.length > 40 && !JSON.stringify(info).includes('<') && /Clic|Click/.test(info.lines[1]), `info: ${JSON.stringify(info)}`);
    await p.eval(`document.querySelector('dialog.info3d .xbtn').click()`);
  await new Promise((r) => setTimeout(r, 300));
  // Brillo medio de la escena en una captura (WebGL no se lee desde la pagina)
  const shotLum = async () => {
    const r = await p.eval(`(() => { const b = document.querySelector('.d3').getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; })()`);
    const png = decodePng(Buffer.from((await p.send('Page.captureScreenshot', { format: 'png', clip: { ...r, scale: 1 } })).result.data, 'base64'));
    let sum = 0, lit = 0;
    for (let i = 0; i < png.data.length; i += 4) { const l = (png.data[i] + png.data[i + 1] + png.data[i + 2]) / 3; sum += l; if (l > 12) lit++; }
    return { mean: sum / (png.data.length / 4), lit: lit / (png.data.length / 4) };
  };
  const off = await shotLum();
  const sc = `document.querySelector('.d3').scene3d`;
  await p.eval(`document.querySelector('.d3head .switch').click()`);
  await new Promise((r) => setTimeout(r, 500));
  const on = await shotLum();
  expect(on.lit > 0.6 && on.mean > off.mean * 1.5, `escena: con 3D ${(on.lit * 100).toFixed(0)} % pintado, brillo ${on.mean.toFixed(1)} frente a ${off.mean.toFixed(1)} apagado`);
  expect(await p.eval(`document.querySelectorAll('.seg2 button')[3].classList.contains('on3d')`), 'pestana 3D sin marca de encendido');
  const stem = await p.eval(`[...${sc}.sprites.keys()][0]`);
  const mouse = async (type, x, y, extra = {}) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
  // Arrastre: 120 px a la derecha de la pantalla
  let s0 = await p.eval(`${sc}.probe('${stem}')`);
  await mouse('mousePressed', s0.x, s0.y);
  for (let k = 1; k <= 6; k++) await mouse('mouseMoved', s0.x + k * 20, s0.y);
  await mouse('mouseReleased', s0.x + 120, s0.y);
  const s1 = await p.eval(`${sc}.probe('${stem}')`);
  expect(s1.pose.placed && Math.abs(s1.x - (s0.x + 120)) < 12 && Math.abs(s1.pose.az - s0.pose.az) > 0.05, `arrastre: pantalla ${s0.x.toFixed(0)} -> ${s1.x.toFixed(0)}, az ${s0.pose.az.toFixed(2)} -> ${s1.pose.az.toFixed(2)}`);
  expect(!(await p.eval(`document.querySelector('.d3btns .d3btn:last-child').hidden`)), 'reset oculto tras mover');
  // Doble clic = omnipresente
  for (let k = 0; k < 2; k++) { await mouse('mousePressed', s1.x, s1.y); await mouse('mouseReleased', s1.x, s1.y); }
  const omni = (await p.eval(`${sc}.probe('${stem}')`)).pose.omni;
  // Pulsacion larga = mute 3D
  await mouse('mousePressed', s1.x, s1.y); await new Promise((r) => setTimeout(r, 650)); await mouse('mouseReleased', s1.x, s1.y);
  const muted = (await p.eval(`${sc}.probe('${stem}')`)).pose.muted;
  expect(omni && muted, `omni ${omni}, mute ${muted}`);
  // Baile: dialogo, iniciar, gira, parar
  await p.eval(`document.querySelector('.d3btns .d3btn').click()`);
  await p.waitFor(`document.querySelector('dialog.dance')`, 3000);
  await p.eval(`document.querySelector('dialog.dance .btn').click()`);
  const a0 = (await p.eval(`${sc}.probe('${stem}')`)).pose.az;
  await new Promise((r) => setTimeout(r, 600));
  const d = await p.eval(`${sc}.probe('${stem}')`);
  const panel = await p.eval(`!document.querySelector('.d3panel').hidden`);
  expect(d.dancing && panel && Math.abs(d.pose.az - a0) > 0.05, `baile: activo ${d.dancing}, panel ${panel}, giro ${(d.pose.az - a0).toFixed(3)} rad`);
  await p.eval(`document.querySelector('.d3btns .d3btn').click()`);
  // Reset: todo al semicirculo, sin omni ni mute
  await p.eval(`document.querySelector('.d3btns .d3btn:last-child').click()`);
  await new Promise((r) => setTimeout(r, 1300));
  const after = await p.eval(`[...${sc}.sprites.keys()].map((k) => ${sc}.probe(k).pose)`);
  expect(after.every((q) => !q.placed && !q.omni && !q.muted && q.rh === 1.5 && q.h === 0), `reset: ${JSON.stringify(after)}`);
  // Tele: caratula con texto blanco abajo y luz trasera con color
  await p.waitFor(`${sc}.screen && ${sc}.screen.token > 0`, 3000);
  await new Promise((r) => setTimeout(r, 300));
  const tv = await p.eval(`(() => { const s = ${sc}.screen;
    const d = s.card.getContext('2d').getImageData(64, 700, 896, 260).data; let white = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 235 && d[i + 1] > 235 && d[i + 2] > 235) white++;
    const g = s.glow.getContext('2d').getImageData(0, 0, 256, 256).data; let lit = 0;
    for (let i = 3; i < g.length; i += 4) if (g[i] > 20) lit++;
    return { white, lit }; })()`);
  expect(tv.white > 500 && tv.lit > 5000, `tele: ${tv.white} px de texto, ${tv.lit} px de luz trasera`);
  // Dollhouse: camara fuera por +X -> esa pared y sus dos pilares se ocultan
  const doll = await p.eval(`(() => { const s = ${sc}; s.camera.position.set(6, 1, 0); s.controls.update(); s.bounds();
    const wall = s.walls.find((w) => w.axis === 'x' && w.sign === 1).mesh.visible;
    const traps = s.traps.map((t) => t.sx + ':' + t.mesh.visible).join(',');
    s.camera.position.set(0, 2, -4); s.controls.update(); s.bounds(); s.dirty = true;
    return { wall, traps }; })()`);
  expect(!doll.wall && doll.traps === '-1:true,-1:true,1:false,1:false', `dollhouse: pared ${doll.wall}, pilares ${doll.traps}`);
  // Mezcla bloqueada con el 3D encendido
  await p.eval(`[...document.querySelectorAll('.seg2 button')][2].click()`);
  const locked = await p.eval(`!!document.querySelector('.note3d') && [...document.querySelectorAll('.stem input')].every((i) => i.disabled)`);
  await p.eval(`[...document.querySelectorAll('.seg2 button')][3].click()`);
  await p.eval(`document.querySelector('.d3head .switch').click()`); // deja el 3D como estaba
  expect(locked, 'mezcla sin bloquear en 3D');
  return `pintado ${(on.lit * 100).toFixed(0)} %, brillo ${off.mean.toFixed(0)} -> ${on.mean.toFixed(0)}, tele ${tv.white} px de texto, dollhouse, arrastre, omni, mute, baile, reset y mezcla bloqueada`;
});

test('3D plano (Rendimiento: Escena 2D): dummy, luces, arrastre sin cruzar la cabeza, altura, omni, mute, baile y reset', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const setScene = async (re) => {
    await p.eval(`document.querySelector('.me .gear').click()`);
    await p.waitFor(`document.querySelector('dialog.settings')`, 3000);
    await p.eval(`[...document.querySelectorAll('dialog.settings .seg button')].find((b) => ${re}.test(b.textContent)).click()`);
    await p.eval(`document.querySelector('dialog.settings .xbtn').click()`);
  };
  await setScene('/2D scene|Escena 2D/');
  try {
    await p.eval(`[...document.querySelectorAll('.seg2 button')][3].click()`);
    await p.waitFor(`document.querySelectorAll('.f3 .f3ic').length === 3 && document.querySelector('.f3 .f3head')?.naturalWidth > 0`, 10000);
    const fl = `document.querySelector('.f3').flat3d`;
    // Leyenda: en el dialogo de info, no sobre la vista (audio3d_info_dialog)
    await p.eval(`document.querySelector('.f3 .d3i').click()`);
    await p.waitFor(`document.querySelector('dialog.info3d')`, 3000);
    const info = await p.eval(`({ over: !!document.querySelector('.f3 .d3legend'), lines: [...document.querySelectorAll('dialog.info3d .i3lg li')].map((l) => l.textContent), bold: [...document.querySelectorAll('dialog.info3d .i3lg li')].every((l) => l.querySelector('b')?.textContent), body: document.querySelector('dialog.info3d p').textContent, sep: !!document.querySelector('dialog.info3d hr') })`);
    expect(!info.over && info.lines.length === 5 && info.bold && info.sep && info.body.length > 40 && !JSON.stringify(info).includes('<') && /Clic|Click/.test(info.lines[1]), `info: ${JSON.stringify(info)}`);
    await p.eval(`document.querySelector('dialog.info3d .xbtn').click()`);
    const st0 = await p.eval(`({ three: !!document.querySelector('.f3 canvas'), veil: getComputedStyle(document.querySelector('.f3veil')).opacity, inert: document.querySelector('.f3stage').classList.contains('inert') })`);
    expect(!st0.three && +st0.veil > 0.7 && st0.inert, `apagado: ${JSON.stringify(st0)}`);
    await p.eval(`document.querySelector('.f3 .d3head .switch').click()`);
    await p.waitFor(`+getComputedStyle(document.querySelector('.f3veil')).opacity < 0.05`, 3000); // luces encendidas
    const stem = await p.eval(`document.querySelector('.f3 .f3ic').dataset.stem`);
    const mouse = async (type, x, y) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    const drag = async (s, dx, dy) => { await mouse('mousePressed', s.x, s.y); for (let k = 1; k <= 8; k++) await mouse('mouseMoved', s.x + dx * k / 8, s.y + dy * k / 8); await mouse('mouseReleased', s.x + dx, s.y + dy); };
    // Arrastre: el icono sigue al raton; hacia abajo = mas cerca de la camara = mas grande
    const s0 = await p.eval(`${fl}.probe('${stem}')`);
    await drag(s0, 90, 60);
    const s1 = await p.eval(`${fl}.probe('${stem}')`);
    expect(s1.pose.placed && Math.abs(s1.x - (s0.x + 90)) < 6 && Math.abs(s1.y - (s0.y + 60)) < 6 && s1.scale > s0.scale,
      `arrastre: (${s0.x.toFixed(0)},${s0.y.toFixed(0)}) -> (${s1.x.toFixed(0)},${s1.y.toFixed(0)}), radio ${s0.pose.fr.toFixed(2)} -> ${s1.pose.fr.toFixed(2)}, escala ${s0.scale.toFixed(2)} -> ${s1.scale.toFixed(2)}`);
    // Sin hueco alrededor de la cabeza: delante del oyente pasa por detras de ella (y se puede agarrar); detras de el, por encima
    const hd = await p.eval(`(() => { const r = document.querySelector('.f3head').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
    const g = await p.eval(`({ ...${fl}.g })`);
    await drag(s1, hd.x - s1.x, hd.y - 10 - s1.y);
    const s2 = await p.eval(`${fl}.probe('${stem}')`);
    expect(Math.hypot(s2.x - hd.x, s2.y - hd.y + 10) < 6, `la cabeza aparta el icono: (${s2.x.toFixed(0)},${s2.y.toFixed(0)}) cabeza (${hd.x.toFixed(0)},${hd.y.toFixed(0)})`);
    const depth = () => p.eval(`({ ic: +getComputedStyle(document.querySelector('.f3ic[data-stem="${stem}"]')).zIndex, head: +getComputedStyle(document.querySelector('.f3head')).zIndex, top: document.elementFromPoint(${fl}.probe('${stem}').x, ${fl}.probe('${stem}').y)?.closest?.('.f3ic')?.dataset.stem })`);
    const dBack = await depth();
    expect(dBack.ic < dBack.head && dBack.top === stem, `delante del oyente: ${JSON.stringify(dBack)}`);
    // Detras: suelo en elipse, a distancia 1 queda a 0.45 del radio bajo la cabeza
    await drag(s2, hd.x - s2.x, hd.y + g.r * 0.45 - s2.y);
    const sb = await p.eval(`${fl}.probe('${stem}')`);
    expect(Math.abs(Math.abs(sb.pose.az) - Math.PI) < 0.1 && Math.abs(sb.pose.fr - 1) < 0.05, `detras: az ${(sb.pose.az * 180 / Math.PI).toFixed(0)} fr ${sb.pose.fr.toFixed(2)}`);
    const dFront = await depth();
    expect(dFront.ic >= dFront.head, `detras del oyente: ${JSON.stringify(dFront)}`);
    // Limite: no se aleja mas de 1.7 radios
    await drag(sb, -sb.x + 4, 0);
    const sf = await p.eval(`${fl}.probe('${stem}')`);
    expect(sf.pose.fr <= 1.7001, `limite: ${sf.pose.fr}`);
    await drag(sf, hd.x - sf.x, hd.y + g.r * 0.45 - sf.y);
    // Altura: el slider vertical de la seleccionada
    await p.eval(`(() => { const r = document.querySelector('.f3 .d3side input'); r.value = 40; r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); })()`);
    const s3 = await p.eval(`${fl}.probe('${stem}')`);
    const elev = Math.atan2(s3.pose.h, s3.pose.rh) * 180 / Math.PI;
    expect(Math.abs(elev - 40) < 0.5, `altura ${elev.toFixed(1)} grados`);
    const sbNow = await p.eval(`${fl}.probe('${stem}')`);
    const liftPx = Math.tan(40 * Math.PI / 180) * 0.9 * g.r;
    expect(Math.abs(hd.y + g.r * 0.45 - liftPx - sbNow.y) < 6, `la elevacion no sube el icono: y ${sbNow.y.toFixed(0)}, esperado ${(hd.y + g.r * 0.45 - liftPx).toFixed(0)}`);
    // Doble clic = omni (y el slider de altura se desactiva); pulsacion larga = mute
    for (let k = 0; k < 2; k++) { await mouse('mousePressed', s3.x, s3.y); await mouse('mouseReleased', s3.x, s3.y); }
    const omni = await p.eval(`({ o: ${fl}.probe('${stem}').pose.omni, cls: document.querySelector('.f3ic[data-stem="${stem}"]').classList.contains('omni'), off: document.querySelector('.f3 .d3side input').disabled })`);
    await mouse('mousePressed', s3.x, s3.y); await new Promise((r) => setTimeout(r, 650)); await mouse('mouseReleased', s3.x, s3.y);
    const muted = (await p.eval(`${fl}.probe('${stem}')`)).pose.muted;
    expect(omni.o && omni.cls && omni.off && muted, `omni ${JSON.stringify(omni)}, mute ${muted}`);
    // Baile con swing: el dialogo lo ofrece; pestanas y un solo slider como en la escena
    await p.eval(`document.querySelector('.f3 .d3btns .d3btn').click()`);
    await p.waitFor(`document.querySelector('dialog.dance')`, 3000);
    const swing = await p.eval(`document.querySelectorAll('dialog.dance .dswing').length`);
    await p.eval(`document.querySelector('.f3ic[data-stem="${stem}"]') && [...document.querySelectorAll('dialog.dance .dcell')].forEach((c) => c.querySelector('.dswing').click())`);
    await p.eval(`document.querySelector('dialog.dance .btn').click()`);
    const other = await p.eval(`[...document.querySelectorAll('.f3 .f3ic')].map((b) => b.dataset.stem).find((k) => k !== '${stem}')`);
    await p.eval(`${fl}.select('${other}')`);
    const a0 = (await p.eval(`${fl}.probe('${other}')`)).pose;
    const h0 = a0.h;
    await new Promise((r) => setTimeout(r, 600));
    const d = await p.eval(`${fl}.probe('${other}')`);
    const pan = await p.eval(`({ sliders: document.querySelectorAll('.f3dance input').length, tabs: document.querySelectorAll('.f3dance .seg button').length, elevOff: document.querySelector('.f3 .d3side input').disabled })`);
    expect(swing === 3 && d.dancing && pan.sliders === 1 && pan.tabs === 3 && Math.abs(d.pose.az - a0.az) > 0.05, `baile: swing ${swing}, activo ${d.dancing}, ${JSON.stringify(pan)}, giro ${(d.pose.az - a0.az).toFixed(3)}`);
    expect(d.pose.h !== h0 && pan.elevOff, `swing: altura ${h0} -> ${d.pose.h}, slider bloqueado ${pan.elevOff}`);
    // Pestana Swing: stem + slider en Hz
    await p.eval(`document.querySelectorAll('.f3dance .seg button')[2].click()`);
    expect(await p.eval(`!!document.querySelector('.f3dance .dwho') && document.querySelector('.f3dance .fxv').textContent.includes('Hz')`), 'pestana swing');
    await p.eval(`document.querySelector('.f3 .d3btns .d3btn').click()`);
    expect(await p.eval(`!document.querySelector('.f3 .d3side input').disabled`), 'al parar, la elevacion se puede tocar');
    // Reset: al semicirculo, sin omni ni mute ni altura
    await p.eval(`document.querySelector('.f3 .d3btns .d3btn:last-child').click()`);
    await new Promise((r) => setTimeout(r, 1300));
    const after = await p.eval(`[...document.querySelectorAll('.f3ic')].map((b) => ${fl}.probe(b.dataset.stem).pose)`);
    expect(after.every((q) => !q.placed && !q.omni && !q.muted && Math.abs(q.fr - 1) < 1e-9 && Math.abs(q.h) < 1e-9), `reset: ${JSON.stringify(after)}`);
    return `sin three.js; arrastre ${s0.pose.fr.toFixed(2)} -> ${s1.pose.fr.toFixed(2)}, fuera de la cabeza, altura 40, omni, mute, baile, reset`;
  } finally {
    // Con el 3D apagado aunque falle: si no, las siguientes abren la cancion en 3D y no ven la mezcla
    await p.eval(`if (document.querySelector('.main').player.audio3d) document.querySelector('.f3 .d3head .switch')?.click()`).catch(() => {});
    // De vuelta a la escena 3D y a Mezcla para el resto
    await setScene('/^3D scene$|^Escena 3D$/');
    await p.eval(`[...document.querySelectorAll('.seg2 button')][2].click()`);
  }
});

test('playlists: vacia, crear con el editor (solo las de la nube), abrirla, volver y borrar', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page, calls = c.fake.pl.calls;
  await p.waitFor(`document.querySelector('.plsec .empty')`, 5000);
  await p.eval(`document.querySelector('.pladd').click()`);
  await p.waitFor(`document.querySelector('dialog.pled')`, 3000);
  // Sin titulo no se envia nada
  const before = calls.length;
  await p.eval(`document.querySelector('.plfoot .btn:not(.ghost)').click()`);
  const noTitle = await p.eval(`document.querySelector('.plerr').textContent`);
  expect(noTitle && calls.length === before, `sin titulo: "${noTitle}", peticiones ${calls.length - before}`);
  await p.eval(`(() => { const i = document.querySelector('dialog.pled input.field'); i.value = 'Ensayo'; i.dispatchEvent(new Event('input')); })()`);
  await p.eval(`[...document.querySelectorAll('dialog.pled .btn.ghost')].find((b) => b.getAttribute('aria-expanded') !== null).click()`);
  const offer = await p.eval(`[...document.querySelectorAll('.plpk b')].map((b) => b.textContent).join(',')`);
  expect(offer === 'Cancion buena', `se ofrecen: ${offer}`); // ni la rota ni la de la cola
  await p.eval(`document.querySelector('.plpk').click()`);
  await p.eval(`document.querySelector('.plfoot .btn:not(.ghost)').click()`);
  await p.waitFor(`!document.querySelector('dialog.pled') && document.querySelector('.plhead:not([hidden])')`, 5000);
  const post = calls.find((x) => x.startsWith('POST /playlists'));
  expect(post && JSON.parse(post.slice(post.indexOf('{'))).songs.length === 1, `POST: ${post}`);
  const opened = await p.eval(`({ head: document.querySelector('.plhead .plt b').textContent, rows: [...document.querySelectorAll('.list .dr b')].map((b) => b.textContent).join(','), side: document.querySelector('.plr .pc').textContent })`);
  expect(opened.head === 'Ensayo' && opened.rows === 'Cancion buena' && opened.side === '1', JSON.stringify(opened));
  await p.eval(`document.querySelector('.plback').click()`);
  const back = await p.eval(`document.querySelectorAll('.list .dr').length`);
  // Borrar desde el menu de la playlist
  await p.eval(`document.querySelector('.plr').click()`);
  await p.waitFor(`document.querySelector('.plhead:not([hidden]) .plopt')`, 3000);
  await p.eval(`document.querySelector('.plopt').click()`);
  await p.eval(`document.querySelector('.plhead .menu .danger').click()`);
  await p.waitFor(`document.querySelector('dialog.cfdlg[open]')`, 3000); // dialogo propio, no el confirm() del navegador
  await p.eval(`document.querySelector('dialog.cfdlg .cfyes').click()`);
  await p.waitFor(`document.querySelector('.plsec .empty') && document.querySelector('.plhead').hidden`, 5000);
  const toastText = await p.eval(`document.querySelector('.toast')?.textContent ?? ''`);
  expect(back === 3 && calls.some((x) => x.startsWith('DELETE /playlists/abcdef012345')) && toastText, `vuelta ${back} filas, aviso "${toastText}"`);
  return `creada y abierta; se ofrece solo ${offer}; borrada ("${toastText}")`;
});

// WAV con LIST INFO + chunk id3 (APIC PNG): lo que leeria MediaMetadataRetriever
function taggedWav(wav) {
  const le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const be = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const ss = (n) => Buffer.from([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
  const png = bandsPng(16, 16, [[[40, 200, 120], 1]]);
  const apic = Buffer.concat([Buffer.from([0]), Buffer.from('image/png\0', 'latin1'), Buffer.from([3, 0]), png]);
  const frame = (id, d) => Buffer.concat([Buffer.from(id), be(d.length), Buffer.from([0, 0]), d]);
  const tag = Buffer.concat([frame('TIT2', Buffer.from('\0Mi tema', 'latin1')), frame('TPE1', Buffer.from('\0La Autora', 'latin1')), frame('APIC', apic)]);
  const id3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0]), ss(tag.length), tag]);
  const chunk = Buffer.concat([Buffer.from('id3 '), le(id3.length), id3, Buffer.alloc(id3.length & 1)]);
  const out = Buffer.concat([wav.subarray(0, 36), chunk, wav.subarray(36)]);
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}

test('anadir: comprueba antes de subir, sube con config; al acabar el job se descarga; reprocesar', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page, up = c.fake.up;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fision-up-'));
  const btnSend = `document.querySelector('dialog.imp .plfoot .btn:not(.ghost)')`;
  try {
    const short = path.join(tmp, 'corta.wav'), good = path.join(tmp, 'subida.wav');
    fs.writeFileSync(short, sineWav(440, 5)); fs.writeFileSync(good, taggedWav(sineWav(440, 20)));
    const choose = async (file) => {
      await p.waitFor(`document.querySelector('input.pick-audio')`, 3000);
      const doc = await p.send('DOM.getDocument', {});
      const q = await p.send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: 'input.pick-audio' });
      await p.send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files: [file] });
    };
    // Sin ventana el selector se cancelaria solo: se intercepta y se rellena el input
    await p.send('Page.enable');
    await p.send('Page.setInterceptFileChooserDialog', { enabled: true });
    await p.eval(`document.querySelector('.addb').click()`);
    await choose(short);
    try { await p.waitFor(`document.querySelector('dialog.imp') && !${btnSend}.disabled`, 5000); }
    catch { throw new Error(`dialogo: ${await p.eval(`JSON.stringify({ dlg: !!document.querySelector('dialog.imp'), input: !!document.querySelector('input.pick-audio'), files: document.querySelector('input.pick-audio')?.files?.length, load: document.querySelector('.imload')?.hidden })`)}`); }
    const warn = await p.eval(`!document.querySelector('.imwarn').hidden`);
    await p.waitFor(`/0:05/.test(document.querySelector('.imtx small').textContent)`, 5000);
    // Sin portada: logo generico; sin x (ya esta Cancelar); variantes plegadas fuera de personalizada
    const gen = await p.eval(`({ gen: !!document.querySelector('.imcv.gen img')?.src.includes('artcover_generic'), x: !!document.querySelector('dialog.imp .xbtn'),
      var: Math.round(document.querySelector('.imvarw').getBoundingClientRect().height) })`);
    expect(gen.gen && !gen.x && gen.var <= 1, /* plegada: solo la raya de 1 px, transparente */ `dialogo de anadir: ${JSON.stringify(gen)}`);
    // Contraste de todo texto del dialogo (4.5:1; 3:1 desde 18.66 px)
    const low = await p.eval(DIALOG_CONTRAST);
    expect(!low.length, `contraste bajo en el dialogo: ${low.join('; ')}`);
    // Corta: no se sube nada
    await p.eval(`${btnSend}.click()`);
    const shortErr = await p.eval(`document.querySelector('dialog.imp .plerr').textContent`);
    expect(warn && /15/.test(shortErr) && up.calls.length === 0, `sin GPU avisa ${warn}; corta: "${shortErr}", subidas ${up.calls.length}`);
    // Cambiar de cancion y pasar a personalizada tocando guitarra
    await p.eval(`document.querySelector('.imhero .btn.ghost').click()`);
    await choose(good);
    await p.waitFor(`/0:20/.test(document.querySelector('.imtx small').textContent)`, 5000);
    // Etiquetas del audio en la tarjeta (titulo, artista, portada y su fondo desenfocado)
    await p.waitFor(`document.querySelector('.imhero.pic .imcv img')?.naturalWidth > 0`, 5000);
    const hero = await p.eval(`[document.querySelector('.imtx b').textContent, document.querySelector('.imtx span').textContent, !!document.querySelector('.imbg img')].join('|')`);
    expect(hero === 'Mi tema|La Autora|true', `tarjeta: ${hero}`);
    await p.eval(`document.querySelectorAll('.imtile')[1].click()`);
    const custom = await p.eval(`document.querySelectorAll('dialog.imp .seg button')[2].getAttribute('aria-checked')`);
    // En personalizada las variantes se despliegan animando la altura: a medio camino y luego enteras
    const vh = () => p.eval(`Math.round(document.querySelector('.imvarw').getBoundingClientRect().height)`);
    await new Promise((r) => setTimeout(r, 60)); const mid = await vh();
    await new Promise((r) => setTimeout(r, 400)); const full = await vh();
    expect(full > 20 && mid < full, `variantes: ${mid} -> ${full} px`);
    up.hold = true;
    await p.eval(`${btnSend}.click()`);
    await p.waitFor(`!document.querySelector('dialog.imp')`, 10000);
    // Mientras procesa, la fila lleva la portada del audio (el server aun no la tiene)
    try { await p.waitFor(`[...document.querySelectorAll('.dr')].some((r) => r.textContent.includes('Subida') && r.querySelector('.cv img'))`, 5000); }
    finally { up.hold = false; }
    const sent = up.calls[0];
    expect(custom === 'true' && sent && /^multipart\/form-data/.test(sent.type) && sent.name === 'subida.wav', `subida: ${JSON.stringify(sent)}`);
    const cfg = JSON.parse(sent.cfg);
    // Server 2.1.0: sin la clave del trombon (ni con false)
    expect(cfg.device === 'cpu' && cfg.chords === 'btc' && cfg.sep.mode === 'personalized' && cfg.sep.stems.guitar.enabled && cfg.sep.stems.bass.enabled && !('trombone' in cfg.sep.stems), `config: ${sent.cfg}`);
    // El job acaba (sondeo de 4 s): la cancion nueva se descarga sola
    await p.waitFor(`[...document.querySelectorAll('.dr')].some((r) => r.textContent.includes('Subida') && !r.classList.contains('cld') && !r.querySelector('.spin'))`, 20000);
    expect(up.zips.includes(H4), `zips pedidos: ${up.zips.join()}`);
    // Reprocesar la que suena desde el menu: form con el config, y se vuelve a bajar
    await p.eval(`[...document.querySelectorAll('.dr')].find((r) => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelector('.top .t h2')?.textContent === 'Cancion buena' && !document.querySelector('canvas.curtain-c')`, 10000);
    const before = up.zips.filter((z) => z === H1).length;
    await p.eval(`document.querySelector('.top .ib').click()`);
    await p.eval(`[...document.querySelectorAll('.menu-pop:not(.leaving) .menuitem')].find((b) => /Reprocesar|Reprocess/.test(b.textContent)).click()`);
    await p.waitFor(`document.querySelector('dialog.imp') && !${btnSend}.disabled`, 5000);
    await p.eval(`${btnSend}.click()`);
    await p.waitFor(`!document.querySelector('dialog.imp')`, 5000);
    const rp = up.calls.find((x) => x.reprocess)?.reprocess ?? '';
    for (let i = 0; i < 80 && up.zips.filter((z) => z === H1).length === before; i++) await new Promise((r) => setTimeout(r, 250));
    const after = up.zips.filter((z) => z === H1).length;
    expect(rp.startsWith('config_json={"sep"') && after > before, `reproceso: "${rp}", zips H1 ${before} -> ${after}`);
    await p.send('Page.setInterceptFileChooserDialog', { enabled: false });
    return `corta rechazada, subida ${sent.name} (${cfg.sep.mode}, ${cfg.device}), descargada al acabar; reproceso y nueva descarga`;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('trombon y cuerdas: filas solo con server >= 3.2.0 / 3.3.0, nota en vientos, clave en el config; aviso de version incompatible', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page, { info, up } = c.fake, btnSend = `document.querySelector('dialog.imp .plfoot .btn:not(.ghost)')`;
  try {
    if (await p.eval(`document.querySelector('.top .t h2')?.textContent`) !== 'Cancion buena') {
      await p.eval(`[...document.querySelectorAll('.dr')].find((r) => r.textContent.includes('Cancion buena')).click()`);
      await p.waitFor(`document.querySelector('.top .t h2')?.textContent === 'Cancion buena' && !document.querySelector('canvas.curtain-c')`, 10000);
    }
    const reprocess = async () => {
      await p.eval(`document.querySelector('.top .ib').click()`);
      await p.eval(`[...document.querySelectorAll('.menu-pop:not(.leaving) .menuitem')].find((b) => /Reprocesar|Reprocess/.test(b.textContent)).click()`);
      await p.waitFor(`document.querySelector('dialog.imp')`, 5000);
    };
    const tbn = `document.querySelectorAll('dialog.imp .imcell')[5]`;
    const str = `document.querySelectorAll('dialog.imp .imcell')[6]`;
    const send = async () => {
      const n = up.calls.length;
      await p.eval(`${btnSend}.click()`);
      await p.waitFor(`!document.querySelector('dialog.imp')`, 5000);
      for (let i = 0; i < 40 && up.calls.length === n; i++) await new Promise((r) => setTimeout(r, 50));
      return JSON.parse(up.calls.at(-1).reprocess.replace(/^config_json=/, ''));
    };
    // 3.2.0: fila entre piano y vientos; marcada -> nota en vientos y clave a true
    info.version = '3.2.0';
    await reprocess();
    await p.waitFor(`!${btnSend}.disabled && !${tbn}.hidden`, 5000);
    const order = await p.eval(`[...document.querySelectorAll('dialog.imp .imtile')].map((b) => b.getAttribute('aria-label')).join(',')`);
    await p.eval(`document.querySelectorAll('dialog.imp .seg button')[2].click()`);
    const noteBefore = await p.eval(`document.querySelector('.imnote').hidden`);
    await p.eval(`${tbn}.querySelector('.imtile').click()`);
    const note = await p.eval(`(() => { const n = document.querySelector('.imnote'); return n.hidden ? '' : n.textContent; })()`);
    const noteIcon = await p.eval(`!!document.querySelector('.imnote .ico svg')`);
    const strHidden = await p.eval(`${str}.hidden`);
    const on = await send();
    expect(order.includes('Piano,Trombón,Cuerdas,Vientos') && noteBefore && note === 'Sin trombón' && noteIcon && on.sep.stems.trombone?.enabled === true
      && strHidden && !('strings' in on.sep.stems),
      `orden ${order}; nota "${note}" (antes oculta ${noteBefore}); cuerdas ocultas ${strHidden}; config ${JSON.stringify(on.sep.stems)}`);
    // 3.3.0: fila de cuerdas tras el trombon, sin nota en vientos, clave a true
    info.version = '3.3.0';
    await reprocess();
    await p.waitFor(`!${btnSend}.disabled && !${str}.hidden`, 5000);
    await p.eval(`document.querySelectorAll('dialog.imp .seg button')[2].click()`);
    if (await p.eval(`${tbn}.querySelector('.imtile').getAttribute('aria-pressed') === 'true'`)) await p.eval(`${tbn}.querySelector('.imtile').click()`);
    await p.eval(`${str}.querySelector('.imtile').click()`);
    const strNote = await p.eval(`document.querySelector('.imnote').hidden`);
    const strIcon = await p.eval(`${str}.querySelector('img')?.getAttribute('src') ?? ''`);
    const son = await send();
    expect(strNote && strIcon.includes('ic_strings') && son.sep.stems.strings?.enabled === true && son.sep.stems.trombone?.enabled === false,
      `nota oculta ${strNote}; icono ${strIcon}; config ${JSON.stringify(son.sep.stems)}`);
    // El server baja a 2.1.0 con el dialogo abierto: la fila se quita, se desmarca y la clave no se manda
    info.version = '2.1.0'; info.delay = 800;
    await reprocess();
    const early = await p.eval(`!${tbn}.hidden`);
    await p.eval(`document.querySelectorAll('dialog.imp .seg button')[2].click(); ${tbn}.querySelector('.imtile').click()`);
    await p.waitFor(`!${btnSend}.disabled`, 5000);
    const gone = await p.eval(`({ row: ${tbn}.hidden && ${str}.hidden, note: document.querySelector('.imnote').hidden })`);
    const off = await send();
    expect(early && gone.row && gone.note && !('trombone' in off.sep.stems) && !('strings' in off.sep.stems), `al abrir ${early}; luego ${JSON.stringify(gone)}; config ${JSON.stringify(off.sep.stems)}`);
    // Server 4.0.0: aviso de version en ajustes
    info.version = '4.0.0'; info.delay = 0;
    await p.eval(`document.querySelector('.me .gear').click()`);
    await p.waitFor(`document.querySelector('.srvbad')`, 5000);
    const line = await p.eval(`[document.querySelector('.srvinc').textContent, document.querySelector('.srvbad').textContent].join('|')`);
    await p.eval(`document.querySelector('dialog.settings .xbtn').click()`);
    expect(line.includes('Compatible: v2.x–3.x') && line.endsWith('|v4.0.0'), `ajustes: ${line}`);
    return 'trombon con 3.2.0, cuerdas con 3.3.0, quitadas en vivo con 2.1.0, aviso con 4.0.0';
  } finally { info.version = '2.1.0'; info.delay = 0; }
});

test('letra: sin letra se elige idioma y se pide; el job de letra no ocupa la fila; al acabar se ve', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page, lyr = c.fake.up.lyr;
  const row = `[...document.querySelectorAll('.dr')].find((r) => r.textContent.includes('Subida'))`;
  await p.eval(`${row}.click()`);
  await p.waitFor(`document.querySelector('.top .t h2')?.textContent === 'Subida' && !document.querySelector('canvas.curtain-c')`, 10000);
  await p.eval(`document.querySelectorAll('.seg2 button')[0].click()`);
  await p.waitFor(`document.querySelector('.lystate .lycard')`, 5000);
  const auto = await p.eval(`document.querySelector('.lycard b').textContent`);
  await p.eval(`document.querySelector('.lycard').click()`);
  await p.waitFor(`document.querySelectorAll('dialog.lydlg .lylang').length === 28`, 3000);
  await p.eval(`[...document.querySelectorAll('.lylang')].find((b) => /Español|Spanish/.test(b.textContent)).click()`);
  await p.eval(`document.querySelector('.lystate .btn:not(.ghost)').click()`);
  await p.waitFor(`document.querySelector('.lystate[role=status]')`, 3000);
  expect(/Auto/.test(auto) && lyr.posts[0] === '{"language":"es"}', `idioma: ${auto} -> POST ${lyr.posts[0]}`);
  // Con el job de letra en marcha la fila no pasa a "procesando"
  await new Promise((r) => setTimeout(r, 500));
  const busyRow = await p.eval(`!!${row}.querySelector('.spin')`);
  try { await p.waitFor(`document.querySelectorAll('.lyrics .cl').length > 0`, 15000); }
  catch { throw new Error(`sin letra: "${await p.eval(`document.querySelector('.view')?.textContent?.slice(0, 120)`)}", sondeos ${lyr.polls}, posts ${lyr.posts.length}`); }
  expect(!busyRow, 'la fila se marco como procesando por el job de letra');
  await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
  return `Auto -> ${lyr.posts[0]}, ${lyr.polls} sondeos, letra visible`;
});

test('acordes nuevos en el server: cambia updated_at -> baja solo chords*.txt y la tira cambia en caliente', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page, ch = c.fake.ch;
  // Acordes de la tira (palabras sueltas)
  const strip = `[...document.querySelectorAll('.strip .c')].flatMap((x) => x.textContent.split(/\\s+/)).filter(Boolean)`;
  const has = (k) => `${strip}.includes('${k}')`;
  await p.eval(`document.querySelectorAll('.seg2 button')[1].click()`);
  expect(await p.eval(has('C')) && !(await p.eval(has('D'))), 'antes: C, sin D');
  ch.body = 'N 0.000\nD 0.500\nG 2.500\nAm 12.000\n'; ch.v = '2026-10-09';
  await p.eval(`document.dispatchEvent(new Event('visibilitychange'))`); // volver a la pestana
  await p.waitFor(has('D'), 8000);
  const gets = ch.gets.join(',');
  expect(gets === 'chords.txt,chords_basic.txt', `pedidos: ${gets}`);
  // Mismo updated_at: no se vuelve a pedir
  await p.eval(`document.dispatchEvent(new Event('visibilitychange'))`);
  await new Promise((r) => setTimeout(r, 800));
  expect(ch.gets.length === 2, `repetido: ${ch.gets.join(',')}`);
  // Deja los acordes como estaban para el resto
  ch.body = 'N 0.000\nC 0.500\nG 2.500\nAm 12.000\n'; ch.v = '2026-10-10';
  await p.eval(`document.dispatchEvent(new Event('visibilitychange'))`);
  await p.waitFor(`!${has('D')}`, 8000);
  await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
  return `C -> D en caliente; pedidos ${gets}`;
});

test('acordes sobre la letra: dos juntos al final de una linea no se pisan', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page, ch = c.fake.ch;
  // Un acorde ancho y E sobre "linea" (1-2 s), la ultima palabra: E se empuja mas alla del final del texto
  ch.body = 'N 0.000\nC 0.500\nA#maj7/G# 1.500\nE 2.000\nG 2.500\nAm 12.000\n'; ch.v = '2026-10-11';
  await p.eval(`document.dispatchEvent(new Event('visibilitychange'))`);
  await p.eval(`document.querySelectorAll('.seg2 button')[0].click()`);
  await p.waitFor(`document.querySelector('.lyopts .lychb:not([hidden])')`, 8000);
  try { await p.waitFor(`[...document.querySelectorAll('.lyrics .lc')].some((e) => e.textContent === 'E')`, 8000); }
  catch { throw new Error(`sin E: cancion "${await p.eval(`document.querySelector('.top .t h2')?.textContent`)}", lc ${await p.eval(`[...document.querySelectorAll('.lyrics .lc, .lyrics .lstrip *')].map((e) => e.className + ':' + e.textContent).join(' ')`)}, pedidos ${ch.gets.join(',')}`); }
  await p.eval(`document.querySelector('.lychb').click()`);
  await new Promise((r) => setTimeout(r, 600));
  const res = await p.eval(`(() => {
    const out = [];
    for (const line of document.querySelectorAll('.lyrics .cl:not(.ins)')) {
      const rs = [...line.querySelectorAll('.lc')].map((e) => ({ t: e.textContent, r: e.getBoundingClientRect() }));
      for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
        const a = rs[i].r, b = rs[j].r;
        if (Math.abs(a.top - b.top) < 2 && a.left < b.right && b.left < a.right) out.push(rs[i].t + '/' + rs[j].t);
      }
    }
    const last = [...document.querySelectorAll('.lyrics .lc')].filter((e) => e.textContent !== 'C' && e.closest('.cl') === [...document.querySelectorAll('.lyrics .cl')][0]).map((e) => Math.round(e.getBoundingClientRect().left));
    return { overlaps: out, last };
  })()`);
  await p.eval(`document.querySelector('.lychb').click()`); // apagado otra vez
  ch.body = 'N 0.000\nC 0.500\nG 2.500\nAm 12.000\n'; ch.v = '2026-10-12';
  await p.eval(`document.dispatchEvent(new Event('visibilitychange'))`);
  await p.waitFor(`![...document.querySelectorAll('.lyrics .lc')].some((e) => e.textContent === 'E')`, 8000);
  await p.eval(`document.querySelectorAll('.seg2 button')[2].click()`);
  expect(res.overlaps.length === 0 && res.last.length === 2, `acordes que se pisan: ${res.overlaps.join(', ')} (fila 1 en x ${res.last})`);
  return `fila 1 en x ${res.last}`;
});

test('exportar: mezcla WAV con metronomo a la carpeta elegida; pista con eco (cola) desde el panel', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  // Carpeta "elegida" = una carpeta de OPFS (el selector real no se automatiza)
  await p.eval(`window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('exp-test', { create: true })`);
  const files = `(async () => { const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('exp-test')).getDirectoryHandle('Prueba - Subida');
    const out = []; for await (const [n, h] of d.entries()) { const f = await h.getFile(); const b = new Uint8Array(await f.slice(0, 12).arrayBuffer()); out.push([n, f.size, String.fromCharCode(...b.subarray(0, 4)), String.fromCharCode(...b.subarray(4, 8))]); } return out; })()`;
  const opt = (i) => p.eval(`document.querySelectorAll('dialog.expdlg .expopt')[${i}].click()`);
  await p.eval(`document.querySelector('.top .ib').click()`);
  await p.eval(`[...document.querySelectorAll('.menu-pop:not(.leaving) .menuitem')].find((b) => /Exportar|Export/.test(b.textContent)).click()`);
  await p.waitFor(`document.querySelector('dialog.expdlg .expopt')`, 3000);
  await opt(0); await opt(0); // mezcla, volumen por defecto
  await p.waitFor(`document.querySelector('dialog.expdlg .expchk input')`, 3000);
  const checks = await p.eval(`[...document.querySelectorAll('dialog.expdlg .expchk')].map((l) => l.textContent).join('|')`);
  await p.eval(`document.querySelector('dialog.expdlg .expchk input').click()`); // metronomo
  await opt(0); // WAV
  await p.waitFor(`!document.querySelector('dialog.expdlg') && /completa|complete/i.test(document.querySelector('.toast')?.textContent ?? '')`, 20000);
  const mix = (await p.eval(files)).find((f) => f[0].includes('_mix_'));
  // 20 s a 48 kHz, estereo PCM16
  expect(/metr/i.test(checks) && mix && /^Prueba - Subida_mix_\d{8}_\d{6}\.wav$/.test(mix[0]) && mix[1] === 44 + 20 * 48000 * 4 && mix[2] === 'RIFF', `mezcla: ${JSON.stringify(mix)}, casillas ${checks}`);
  // Pista con eco desde el panel: casilla de efectos marcada y cola tras los 20 s
  await p.eval(`[...document.querySelectorAll('.stem .nm')].find(b => /Voz|Vocals/.test(b.textContent)).click()`);
  await p.waitFor(`document.querySelector('.fxtop .expb')`, 3000);
  await p.eval(`(() => { const r = document.querySelectorAll('.fxpanel input')[2]; r.value = '60'; r.dispatchEvent(new Event('input')); })()`);
  await p.eval(`document.querySelector('.fxtop .expb').click()`);
  await p.waitFor(`document.querySelector('dialog.expdlg .expopt')`, 3000);
  const fxOn = await p.eval(`[...document.querySelectorAll('dialog.expdlg .expchk')].some((l) => /efect|effect/i.test(l.textContent) && l.querySelector('input').checked)`);
  const m4a = await p.eval(`!document.querySelectorAll('dialog.expdlg .expopt')[1].hidden`);
  await opt(m4a ? 1 : 0);
  await p.waitFor(`!document.querySelector('dialog.expdlg')`, 30000);
  const one = (await p.eval(files)).find((f) => f[0].includes('_vocals_'));
  const ok = m4a ? one?.[3] === 'ftyp' && one[1] > 50000 : one?.[1] > 44 + 20 * 48000 * 4;
  expect(fxOn && ok, `pista: ${JSON.stringify(one)}, efectos marcados ${fxOn}, m4a ${m4a}`);
  await p.eval(`(() => { const r = document.querySelectorAll('.fxpanel input')[2]; r.value = '0'; r.dispatchEvent(new Event('input')); })()`);
  return `mezcla ${mix[0]} (${(mix[1] / 1048576).toFixed(1)} MB); pista ${one[0]} (${(one[1] / 1024).toFixed(0)} KB${m4a ? ', M4A' : ''})`;
});

test('borrar: en cola se saca de la cola; descargada borra la copia (y para si suena); nube con 409 y luego borrada', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page, del = c.fake.del;
  const row = (t) => `[...document.querySelectorAll('.drw')].find((r) => r.querySelector('.dr').textContent.includes('${t}'))`;
  const menu = async (t) => {
    await p.eval(`${row(t)}.querySelector('.more').click()`);
    await p.waitFor(`document.querySelector('.menu.rowmenu:not(.leaving)')`, 3000);
    return p.eval(`[...document.querySelectorAll('.menu.rowmenu:not(.leaving) button')].map((b) => b.textContent + (b.disabled ? ' (off)' : ''))`);
  };
  // Cada borrado pide confirmacion en el dialogo de la app (icono, texto, cancion afectada) y se acepta
  const asked = [];
  const pickItem = async (label) => {
    await p.eval(`window.confirm = () => { throw new Error('confirm() nativo'); }; [...document.querySelectorAll('.menu.rowmenu:not(.leaving) button')].find((b) => b.textContent === '${label}').click()`);
    await p.waitFor(`document.querySelector('dialog.cfdlg[open]')`, 3000);
    asked.push(await p.eval(`document.querySelector('dialog.cfdlg').textContent`));
    await p.eval(`document.querySelector('dialog.cfdlg .cfyes').click()`);
  };
  // El menu cabe en la ventana (fijo, no lo recorta la lista)
  const queueItems = await menu('Cancion en cola');
  const box = await p.eval(`(() => { const r = document.querySelector('.menu.rowmenu:not(.leaving)').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0; })()`);
  await pickItem(queueItems[0]);
  await p.waitFor(`!${row('Cancion en cola')}.querySelector('.spin')`, 10000);
  expect(box && /cola|queue/i.test(queueItems[0]) && del.calls[0] === 'DELETE /jobs/j', `cola: ${queueItems} -> ${del.calls}, en ventana ${box}`);
  // La que suena (Subida, descargada): borra la copia, para y vuelve el centro vacio; queda en la nube
  const localItems = await menu('Subida');
  await pickItem(localItems.at(-1));
  await p.waitFor(`document.querySelector('.main.idle') && ${row('Subida')}.querySelector('.dr').classList.contains('cld')`, 5000);
  expect(/Borrar canción|Delete song/.test(localItems.at(-1)) && del.calls.length === 1, `local: ${localItems}, llamadas ${del.calls}`);
  // Solo en el server: el 1er intento da 409 (aviso y se queda), el 2o la quita de la lista
  const cloudItems = await menu('Cancion rota');
  await pickItem(cloudItems.at(-1));
  await p.waitFor(`/procesándose|processing/.test(document.querySelector('.toast')?.textContent ?? '')`, 5000);
  const stays = await p.eval(`!!${row('Cancion rota')}`);
  await menu('Cancion rota');
  await pickItem(cloudItems.at(-1));
  await p.waitFor(`!${row('Cancion rota')}`, 5000);
  expect(/nube|cloud/i.test(cloudItems.at(-1)) && stays && del.calls.join() === 'DELETE /jobs/j,DELETE H2 409,DELETE H2', `nube: ${cloudItems} -> ${del.calls}, tras 409 sigue ${stays}`);
  const names = ['Cancion en cola', 'Subida', 'Cancion rota', 'Cancion rota'];
  expect(asked.length === 4 && asked.every((x, i) => x.includes(names[i])), `dialogos sin el nombre de la cancion: ${JSON.stringify(asked)}`);
  return `cola cancelada, copia local borrada con la cancion sonando, nube 409 -> borrada; ${asked.length} dialogos con su cancion`;
});

test('sin red: entra con la sesion guardada, biblioteca y playlists de la copia offline; lo descargado suena', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page, net = c.fake.net;
  const before = await p.eval(`[...document.querySelectorAll('.dr b')].map((b) => b.textContent).join('|')`);
  net.down = true;
  await p.goto(c.url);
  await p.waitFor(`document.querySelector('.me .who span.off') && document.querySelectorAll('.dr').length === ${before.split('|').length}`, 15000);
  const st = await p.eval(`({ srv: document.querySelector('.me .who span').textContent, rows: [...document.querySelectorAll('.dr b')].map((b) => b.textContent).join('|'), login: !!document.querySelector('.login') })`);
  expect(!st.login && /Servidor sin conexi|Server offline/.test(st.srv), `estado: ${JSON.stringify(st)}`);
  // Offline: nube con eslabon (ic_cloud_link) en rojo fijo
  const cloud = `document.querySelector('.me .ccloud')`;
  const cl = () => p.eval(`({ vis: ${cloud}.checkVisibility(), color: getComputedStyle(${cloud}).color, op: +getComputedStyle(${cloud}).opacity, path: ${cloud}.querySelector('path').getAttribute('d'), label: ${cloud}.getAttribute('aria-label') })`);
  const c0 = await cl();
  expect(c0.vis && c0.color === 'rgb(224, 72, 72)' && c0.path.startsWith('M1.16,14.15') && /sin conexi|offline/i.test(c0.label), `offline: ${JSON.stringify(c0)}`);
  expect(st.rows === before, `filas offline ${st.rows} vs ${before}`);
  // Una descargada se abre y suena sin server
  const local = `[...document.querySelectorAll('.dr')].find((r) => !r.classList.contains('cld'))`;
  expect(await p.eval(`!!${local}`), 'hay una descargada');
  await p.eval(`${local}.click()`);
  await p.waitFor(`document.querySelector('.pbar .seek .meta span') && document.querySelector('.pbar .seek .meta span').textContent !== '00:00'`, 15000);
  // Vuelve la red: se quita el aviso
  net.down = false;
  await p.eval(`dispatchEvent(new Event('online'))`);
  await p.waitFor(`!document.querySelector('.me .who span.off')`, 8000);
  // Reconectado: pasa a verde Fision (aunque el acento sea otro), 3 s y se apaga
  await new Promise((r) => setTimeout(r, 800));
  const c1 = await cl();
  expect(c1.vis && c1.color === 'rgb(39, 179, 151)' && c1.op === 1 && /en l[ií]nea|online/i.test(c1.label), `reconectado: ${JSON.stringify(c1)}`);
  await p.eval(`dispatchEvent(new Event('online'))`); // otro aviso de red no alarga ni corta el destello
  await p.waitFor(`!${cloud}.checkVisibility()`, 4000);
  return `${st.srv}; ${st.rows.split('|').length} filas; suena una descargada`;
});

test('tour: biblioteca al entrar (Escape lo repite, Omitir lo cierra); reproductor sobre Mezcla con leyendas; Ver tour', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`localStorage.removeItem('fision.onboarding'); localStorage.setItem('fision.view', 'mix')`);
  await p.goto(c.url);
  await p.waitFor(`document.querySelector('.coach.in .coach-card')`, 15000);
  await new Promise((r) => setTimeout(r, 300));
  // Paso 1: el hueco rodea "Anadir", la tarjeta no lo tapa, y el clic no llega a lo de debajo
  const s1 = await p.eval(`(() => {
    const ring = document.querySelector('.coach-ring').getBoundingClientRect(), add = document.querySelector('.addb').getBoundingClientRect();
    const card = document.querySelector('.coach-card').getBoundingClientRect();
    const inside = ring.left <= add.left && ring.top <= add.top && ring.right >= add.right && ring.bottom >= add.bottom;
    const hit = card.left < ring.right && ring.left < card.right && card.top < ring.bottom && ring.top < card.bottom;
    const top = document.elementFromPoint(add.left + add.width / 2, add.top + add.height / 2);
    return { n: document.querySelector('.coach-n').textContent, inside, hit, blocked: !!top?.closest('.coach'), clip: getComputedStyle(document.querySelector('.coach-veil')).clipPath.startsWith('path') };
  })()`);
  expect(s1.n === '1/6' && s1.inside && !s1.hit && s1.blocked && s1.clip, `paso 1: ${JSON.stringify(s1)}`);
  // Clic dentro del hueco = siguiente; el hueco se desliza al buscador
  await p.eval(`(() => { const r = document.querySelector('.addb').getBoundingClientRect(); document.querySelector('.coach').dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 5, clientY: r.top + 5 })); })()`);
  await new Promise((r) => setTimeout(r, 600));
  const s2 = await p.eval(`(() => { const ring = document.querySelector('.coach-ring').getBoundingClientRect(), f = document.querySelector('.find').getBoundingClientRect();
    return { n: document.querySelector('.coach-n').textContent, inside: ring.left <= f.left && ring.top <= f.top && ring.right >= f.right && ring.bottom >= f.bottom }; })()`);
  expect(s2.n === '2/6' && s2.inside, `paso 2: ${JSON.stringify(s2)}`);
  // Escape = salir a medias: se va y no queda hecho
  await p.eval(`document.querySelector('.coach').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await p.waitFor(`!document.querySelector('.coach')`, 3000);
  const afterEsc = await p.eval(`localStorage.getItem('fision.onboarding')`);
  expect(afterEsc === null, `Escape no lo da por hecho: ${afterEsc}`);
  await p.goto(c.url);
  await p.waitFor(`document.querySelector('.coach.in .coach-skip')`, 15000);
  await p.eval(`document.querySelector('.coach-skip').click()`);
  await p.waitFor(`!document.querySelector('.coach')`, 3000);
  const lib = await p.eval(`JSON.parse(localStorage.getItem('fision.onboarding')).library`);
  expect(lib === true, 'Omitir lo da por hecho');
  // Reproductor: al abrir la descargada, sobre Mezcla
  await p.eval(`[...document.querySelectorAll('.dr')].find((r) => !r.classList.contains('cld')).click()`);
  await p.waitFor(`document.querySelector('.coach.in .coach-card')`, 20000);
  await new Promise((r) => setTimeout(r, 300));
  const pl1 = await p.eval(`({ n: document.querySelector('.coach-n').textContent, t: document.querySelector('.coach-t').textContent,
    legend: [...document.querySelectorAll('.coach-lg > div')].map((d) => !!d.querySelector('img, svg') + ':' + d.textContent) })`);
  expect(pl1.n === '1/6' && pl1.legend.length === 4 && pl1.legend.every((l) => l.startsWith('true:')), `reproductor paso 1: ${JSON.stringify(pl1)}`);
  const seen = [pl1.t];
  for (let i = 0; i < 6 && await p.eval(`!!document.querySelector('.coach-next')`); i++) {
    const n = await p.eval(`document.querySelector('.coach-n').textContent`);
    if (n === '5/6') seen.push(`barra con ${await p.eval(`document.querySelectorAll('.coach-lg > div').length`)} leyendas`);
    await p.eval(`document.querySelector('.coach-next').click()`);
    await new Promise((r) => setTimeout(r, 500));
  }
  await p.waitFor(`!document.querySelector('.coach')`, 3000);
  const done = await p.eval(`JSON.parse(localStorage.getItem('fision.onboarding'))`);
  expect(done.player === true && seen.includes('barra con 4 leyendas'), `reproductor: ${JSON.stringify(done)} ${seen}`);
  // Ver tour (Ajustes): aviso en la fila, y al cerrar empieza el de la biblioteca
  await p.eval(`document.querySelector('.me .gear').click()`);
  await p.waitFor(`document.querySelector('dialog.settings[open]')`, 3000);
  await p.eval(`[...document.querySelectorAll('dialog.settings .btn.ghost')].find((b) => /Ver tour|View tour/.test(b.textContent)).click()`);
  const note = await p.eval(`[...document.querySelectorAll('dialog.settings small[role=status]')].some((s) => !s.hidden && s.checkVisibility())`);
  await p.eval(`document.querySelector('dialog.settings .xbtn').click()`);
  await p.waitFor(`document.querySelector('.coach.in')`, 5000);
  await p.eval(`document.querySelector('.coach-skip').click()`);
  await p.waitFor(`!document.querySelector('.coach')`, 3000);
  expect(note, 'aviso de Ver tour');
  return `biblioteca 6 pasos (Escape repite, Omitir cierra); reproductor: ${seen.join(' · ')}; Ver tour vuelve a empezar`;
});

test('licencias: lista desde Ajustes, detalle con texto y enlace, volver', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.eval(`document.querySelector('.me .gear').click()`);
  await p.waitFor(`document.querySelector('dialog.settings[open]')`, 3000);
  await p.eval(`[...document.querySelectorAll('dialog.settings .btn.ghost')].find((b) => /licencias|licenses/i.test(b.textContent)).click()`);
  await p.waitFor(`document.querySelector('dialog.licenses[open] .lic-row')`, 3000);
  const rows = await p.eval(`[...document.querySelectorAll('.lic-row b')].map((b) => b.textContent)`);
  await p.eval(`[...document.querySelectorAll('.lic-row')].find((r) => r.textContent.startsWith('three.js')).click()`);
  const det = await p.eval(`({ title: document.querySelector('dialog.licenses h2').textContent, text: document.querySelector('.lic-text').textContent,
    href: document.querySelector('.lic-visit').href, rel: document.querySelector('.lic-visit').rel,
    hscroll: document.querySelector('dialog.licenses').scrollWidth > document.querySelector('dialog.licenses').clientWidth })`);
  // Texto largo (SoundTouch, LGPL): "Visitar proyecto" fijo abajo, visible sin desplazar
  await p.eval(`document.querySelector('dialog.licenses .btn.ghost').click()`);
  await p.eval(`[...document.querySelectorAll('.lic-row')].find((r) => r.textContent.startsWith('SoundTouch')).click(); document.querySelector('dialog.licenses').style.maxHeight = '420px'`); // ventana baja: el texto no cabe
  const stick = await p.eval(`(() => { const d = document.querySelector('dialog.licenses'), v = document.querySelector('.lic-visit').getBoundingClientRect(), r = d.getBoundingClientRect();
    return { long: d.scrollHeight > d.clientHeight + 100, inView: v.top >= r.top && v.bottom <= r.bottom, hit: document.elementFromPoint(v.left + 5, v.top + 5)?.closest('.lic-visit') !== null }; })()`);
  expect(stick.long && stick.inView && stick.hit, `Visitar proyecto fijo abajo: ${JSON.stringify(stick)}`);
  await p.eval(`document.querySelector('dialog.licenses .btn.ghost').click()`);
  const back = await p.eval(`document.querySelectorAll('dialog.licenses .lic-row').length`);
  await p.eval(`document.querySelector('dialog.licenses .xbtn').click(); document.querySelector('dialog.settings .xbtn').click()`);
  for (const need of ['SoundTouch', 'three.js', 'mp4-muxer', 'Emscripten', 'KEMAR HRTF dataset', 'Noto Sans', 'Downbeat click sounds', 'Material Icons']) expect(rows.includes(need), `falta ${need}: ${rows}`);
  expect(det.title === 'three.js' && det.text.includes('three.js authors') && det.href === 'https://threejs.org/' && det.rel.includes('noopener') && !det.hscroll,
    `detalle: ${JSON.stringify({ ...det, text: det.text.slice(0, 40) })}`);
  expect(back === rows.length, `volver: ${back}`);
  return `${rows.length} entradas; detalle con texto y enlace`;
});

test('10 idiomas a 1280x800: sin solapes, recortes ni scroll con los textos de cada uno', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  await p.size(1280, 800);
  const setLangPref = (l) => p.eval(`(() => { const s = JSON.parse(localStorage.getItem('fision.settings') || '{}'); s.lang = ${JSON.stringify(l)}; localStorage.setItem('fision.settings', JSON.stringify(s)); })()`);
  const bad = [], seen = [];
  try {
    for (const lang of ['en', 'es', 'ca', 'uk', 'pt-BR', 'fr', 'de', 'it', 'ru', 'zh-Hans']) {
      await setLangPref(lang);
      await p.goto(c.url);
      await p.waitFor(`document.querySelectorAll('.dr').length === 3`, 20000);
      await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
      await p.waitFor(`document.querySelectorAll('.stem').length === 3 && document.querySelectorAll('.act').length === 4`, 20000);
      await new Promise((r) => setTimeout(r, 400));
      const m = await p.eval(MEASURE);
      const htmlLang = await p.eval(`document.documentElement.lang`);
      const issues = [...m.overlap, ...m.clipped.map((x) => `recortado ${x}`), ...(m.hscroll || m.vscroll ? ['scroll'] : [])];
      if (htmlLang !== lang) issues.push(`lang=${htmlLang}`);
      if (m.measured < 30) issues.push(`solo ${m.measured} textos`);
      if (issues.length) bad.push(`${lang}: ${issues.join('; ')}`);
      seen.push(`${lang} ${m.measured}`);
    }
  } finally { await setLangPref(''); }
  expect(!bad.length, bad.join(' | '));
  return seen.join(', ');
});

test('movil 412x915: biblioteca de Android, pestanas, reproductor a pantalla completa, atras y mini-player', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const box = (sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || !e.checkVisibility()) return null; const r = e.getBoundingClientRect(); return { t: r.top, b: r.bottom, l: r.left, r: r.right, h: r.height }; })()`);
  try {
    await p.size(412, 915);
    await p.eval(`localStorage.setItem('fision.onboarding', JSON.stringify({ library: true, player: true }))`); // sin tours encima
    await p.goto(c.url);
    await p.waitFor(`document.querySelector('.app.mob') && document.querySelectorAll('.dr').length === 3`, 20000);
    // Biblioteca: bloques en orden, sin solapes ni scroll horizontal; el reproductor no se ve
    const order = ['.mhd', '.mtitle', '.pane > .frow', '.chiprow', '.pane > .list', '.mnav'];
    const boxes = await Promise.all(order.map(box));
    order.forEach((s, i) => expect(boxes[i], `no se ve ${s}`));
    for (let i = 1; i < boxes.length; i++) expect(boxes[i].t >= boxes[i - 1].b - 0.5, `${order[i]} pisa a ${order[i - 1]}: ${boxes[i].t} < ${boxes[i - 1].b}`);
    expect(boxes.at(-1).b <= 915.5, `pestanas fuera: ${boxes.at(-1).b}`);
    const st = await p.eval(`({ hs: document.documentElement.scrollWidth > innerWidth, main: !!document.querySelector('.main')?.checkVisibility(), side: ['.pane .hd', '.pane .me'].some(s => document.querySelector(s)?.checkVisibility()),
      ph: document.querySelector('.find input').placeholder, more: getComputedStyle(document.querySelector('.drw .more')).opacity, row: document.querySelector('.dr').getBoundingClientRect().height,
      cv: document.querySelector('.dr .cv').getBoundingClientRect().width })`);
    expect(!st.hs && !st.main && !st.side, `biblioteca movil: ${JSON.stringify(st)}`);
    expect(st.ph === 'Buscar en la biblioteca' && st.more === '1' && st.row === 75 && st.cv === 54, `filas / buscador: ${JSON.stringify(st)}`);
    // Tactil: sin resaltado azul del navegador, sin seleccion al mantener, sin deslizar para recargar
    const tch = await p.eval(`(() => { const b = getComputedStyle(document.querySelector('.drw .more')), r = getComputedStyle(document.documentElement);
      return { tap: b.webkitTapHighlightColor, sel: b.userSelect, over: r.overscrollBehaviorY, body: getComputedStyle(document.body).overscrollBehaviorY, input: getComputedStyle(document.querySelector('.find input')).userSelect }; })()`);
    expect(tch.tap === 'rgba(0, 0, 0, 0)' && tch.sel === 'none' && tch.over === 'none' && tch.body === 'none' && tch.input !== 'none', `tactil: ${JSON.stringify(tch)}`);
    // Menus (ordenar y ⋮ de la fila): texto centrado en vertical en cada opcion
    const offCenter = () => p.eval(`[...document.querySelectorAll('.menu.rowmenu:not(.leaving) button')].map((b) => { const r = document.createRange(); r.selectNodeContents(b); const t = r.getBoundingClientRect(), o = b.getBoundingClientRect(); return Math.abs((t.top + t.bottom) / 2 - (o.top + o.bottom) / 2); })`);
    for (const open of ['.msort', '.drw .more']) {
      await p.eval(`document.querySelector('${open}').click()`);
      await p.waitFor(`document.querySelector('.menu.rowmenu:not(.leaving)')`);
      const off = await offCenter();
      expect(off.length > 0 && off.every((v) => v <= 1), `${open}: texto descentrado ${off}`);
      await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
      await p.waitFor(`!document.querySelector('.menu.rowmenu')`);
    }
    // Pestana Playlists y vuelta
    await p.eval(`document.querySelectorAll('.mnav button')[1].click()`);
    const pl = await p.eval(`({ title: document.querySelector('.mtitle').textContent, pls: document.querySelector('.plsec').checkVisibility(), list: document.querySelector('.pane > .list').checkVisibility(), ph: document.querySelector('.mpl input').placeholder })`);
    expect(pl.title === 'Playlists' && pl.pls && !pl.list && pl.ph === 'Buscar en tus playlists', `pestana playlists: ${JSON.stringify(pl)}`);
    await p.eval(`document.querySelectorAll('.mnav button')[0].click()`);
    // Abrir: reproductor a pantalla completa, sin lateral ni mini
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelector('.app.onplayer') && document.querySelectorAll('.stem').length === 3 && !document.querySelector('canvas.curtain-c')`, 20000);
    const pv = await p.eval(`({ pane: document.querySelector('.pane').checkVisibility(), mini: document.querySelector('.mini').checkVisibility(), back: !!document.querySelector('.mback')?.checkVisibility(),
      hs: document.documentElement.scrollWidth > innerWidth, bar: document.querySelector('.pbar').getBoundingClientRect().bottom })`);
    expect(!pv.pane && !pv.mini && pv.back && !pv.hs && pv.bar <= 915.5, `reproductor movil: ${JSON.stringify(pv)}`);
    // ⌄ = a la biblioteca; el mini-player lleva la cancion y no tapa las pestanas
    await p.eval(`document.querySelector('.mback').click()`);
    await p.waitFor(`!document.querySelector('.app.onplayer') && document.querySelector('.mini').checkVisibility()`);
    const [mini, nav] = [await box('.mini'), await box('.mnav')];
    expect(mini.b <= nav.t && mini.h === 64, `mini ${JSON.stringify(mini)} / pestanas ${JSON.stringify(nav)}`);
    expect(await p.eval(`document.querySelector('.mini .mtx:nth-child(2) b').textContent === 'Cancion buena'`), 'mini sin titulo');
    // Play/pausa desde el mini
    const playing0 = await p.eval(`document.querySelector('.main').player.playing`);
    await p.eval(`document.querySelector('.mplay').click()`);
    await p.waitFor(`document.querySelector('.main').player.playing === ${!playing0}`);
    // Tocar el mini = reproductor; atras del sistema = biblioteca
    const sw = await box('.mswipe');
    const tap = async (type, x) => p.send('Input.dispatchMouseEvent', { type, x, y: sw.t + sw.h / 2, button: 'left', clickCount: 1 });
    await tap('mousePressed', sw.l + 60); await tap('mouseReleased', sw.l + 60);
    await p.waitFor(`document.querySelector('.app.onplayer')`);
    await p.eval(`history.back()`);
    await p.waitFor(`!document.querySelector('.app.onplayer')`);
    // Arrastre sin cancion al lado: vuelve a su sitio y sigue la misma
    await tap('mousePressed', sw.l + 200);
    for (let x = 200; x >= 40; x -= 20) await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sw.l + x, y: sw.t + sw.h / 2, button: 'left', buttons: 1 });
    await tap('mouseReleased', sw.l + 40);
    await new Promise((r) => setTimeout(r, 400));
    const after = await p.eval(`({ open: !!document.querySelector('.app.onplayer'), x: getComputedStyle(document.querySelector('.mini .mtx:nth-child(2)')).transform, t: document.querySelector('.mini .mtx:nth-child(2) b').textContent })`);
    expect(!after.open && after.t === 'Cancion buena' && /^(none|matrix\(1, 0, 0, 1, 0, 0\))$/.test(after.x), `arrastre sin vecina: ${JSON.stringify(after)}`);
    // Volver a escritorio: todo como estaba
    await p.size(1440, 900);
    await p.waitFor(`!document.querySelector('.app.mob')`);
    const desk = await p.eval(`({ mob: !!document.querySelector('.app.mob'), main: document.querySelector('.main').checkVisibility(), pane: document.querySelector('.pane .hd').checkVisibility(), mini: document.querySelector('.mini').checkVisibility() })`);
    expect(!desk.mob && desk.main && desk.pane && !desk.mini, `escritorio tras movil: ${JSON.stringify(desk)}`);
    return `bloques ${order.length} en orden, mini ${mini.t}-${mini.b} sobre pestanas ${nav.t}`;
  } finally { await p.size(1440, 900); }
});

test('movil: reproductor de Android (tira arriba, BPM, 6 botones, hojas de tono / metronomo / stem, solo, pildora de acordes)', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const P = `document.querySelector('.main').player`;
  const vis = (sel) => `!!document.querySelector(${JSON.stringify(sel)})?.checkVisibility()`;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await p.size(412, 915);
    await p.eval(`localStorage.setItem('fision.onboarding', JSON.stringify({ library: true, player: true }))`); // sin tours encima
    await p.goto(c.url);
    await p.waitFor(`document.querySelector('.app.mob') && document.querySelectorAll('.dr').length === 3`, 20000);
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    // Al revelar, los sliders suben desde 0 en cascada
    await p.waitFor(`document.querySelectorAll('.stem').length === 3 && [...document.querySelectorAll('.stem > .sl')].some((r) => +r.value < 70)`, 20000);
    await p.waitFor(`document.querySelector('.app.onplayer') && document.querySelectorAll('.stem').length === 3 && !document.querySelector('canvas.curtain-c')`, 20000);
    await p.waitFor(vis('.mstrip .strip'));
    // Bug de JP: los acordes se cargan otra vez (refresco, cifrado) con la tira ya visible: la nueva sustituye a la vieja y sigue a la cancion
    await p.eval(`(() => { const v = document.querySelector('.main').view; v.setChords(v.beats.cells, v.beats.beatsPerBar); })()`);
    expect(await p.eval(`document.querySelector('.main').view.chords.strip.el.parentElement === document.querySelector('.mstrip')`), 'la tira nueva no esta en pantalla');
    await p.eval(`${P}.seek(3000)`);
    await p.waitFor(`document.querySelector('.mstrip .c.now')`, 5000);
    await wait(1000);
    expect(await p.eval(`[...document.querySelectorAll('.stem')].every((e) => +e.querySelector('.sl').value === +e.querySelector('.val').textContent)`), 'la cascada acaba en el valor real');
    // Disposicion: titulo, tira, mezcla y abajo BPM, posicion, transporte y 6 botones; sin pestanas de escritorio
    const lay = await p.eval(`(() => { const b = (s) => document.querySelector(s).getBoundingClientRect();
      return { title: document.querySelector('.mtt').textContent, tabs: ${vis('.vbar')}, acts: ${vis('.pbar .acts')}, opts: document.querySelectorAll('.mopts .mo').length,
        bpm: document.querySelector('.mbpm').textContent, more: document.querySelectorAll('.stem .mmore').length, name: ${vis('.stem .nm')},
        order: ['.top', '.mstrip', '.view', '.mbpm', '.pbar .seek', '.pbar .btns', '.mopts'].map(s => [b(s).top, b(s).bottom]),
        hs: document.documentElement.scrollWidth > innerWidth, rowH: b('.stem').height }; })()`);
    expect(lay.title === 'Prueba - Cancion buena' && !lay.tabs && !lay.acts && lay.opts === 6 && lay.more === 3 && !lay.name && !lay.hs, `disposicion: ${JSON.stringify(lay)}`);
    // Acorde largo: la letra cabe en su casilla (se mide tras cargar la fuente)
    await p.eval(`document.fonts.ready.then(() => new Promise((r) => setTimeout(r, 200)))`);
    const fit = await p.eval(`[...document.querySelectorAll('.mstrip .c')].filter((c) => c.textContent).map((c) => { const q = document.createRange(); q.selectNodeContents(c); return [c.textContent, q.getBoundingClientRect().width, c.getBoundingClientRect().width]; })`);
    expect(fit.some((f) => f[0].length >= 6) && fit.every((f) => f[1] <= f[2] - 2), `acordes fuera de la casilla: ${JSON.stringify(fit.filter((f) => f[1] > f[2] - 2))}, ${fit.length}`);
    expect(/^BPM: \d+$/.test(lay.bpm) && lay.rowH === 78, `BPM / filas: ${lay.bpm} ${lay.rowH}`);
    for (let i = 1; i < lay.order.length; i++) expect(lay.order[i][0] >= lay.order[i - 1][1] - 0.5, `bloque ${i} pisa al anterior: ${JSON.stringify(lay.order)}`);
    expect(lay.order.at(-1)[1] <= 915.5, `botones fuera: ${lay.order.at(-1)[1]}`);
    // Letra y 3D: se encienden y apagan desde su boton, con el boton en acento
    // Iconos de stem por mascara, ya en memoria: una fila nueva no espera a la red
    await p.waitFor(`[...document.querySelectorAll('.stem .mi.s')].every((e) => e.style.getPropertyValue('--ic').startsWith('url("data:'))`, 5000);
    // Cambio de vista: la saliente se funde (y no queda) y la entrante anima
    await p.eval(`document.querySelector('.mo-lyrics').click()`);
    const vt = await p.eval(`({ ghost: !!document.querySelector('.vghost .stem'), anim: document.querySelector('.main > .view:not(.vghost)').getAnimations().length })`);
    expect(vt.ghost && vt.anim === 1, `transicion: ${JSON.stringify(vt)}`);
    await wait(500);
    expect(await p.eval(`!document.querySelector('.vghost')`), 'la vista saliente no se quita');
    await p.eval(`document.querySelector('.mo-lyrics').click()`);
    await wait(500);
    expect(await p.eval(`[...document.querySelectorAll('.stem .mi.s')].every((e) => e.style.getPropertyValue('--ic').startsWith('url("data:'))`), 'al volver, los iconos no estan en memoria');
    // Restaurar: el slider recorre el camino, no salta
    await p.eval(`(() => { const r = document.querySelector('.stem > .sl'); r.value = 20; r.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.stem .rs').click(); })()`);
    await wait(120);
    const mid = await p.eval(`+document.querySelector('.stem > .sl').value`);
    await wait(350);
    const end = await p.eval(`+document.querySelector('.stem > .sl').value`);
    expect(mid > 20 && mid < 75 && end === 75, `slider: a medias ${mid}, final ${end}`);
    // Medidas de las capturas de Android: casilla 44x60, titulo y BPM con la letra del movil de JP
    const sz = await p.eval(`(() => { const c = document.querySelector('.mstrip .c').getBoundingClientRect(), f = (q) => parseFloat(getComputedStyle(document.querySelector(q)).fontSize);
      return { w: c.width, h: c.height, chord: f('.mstrip .c'), title: f('.mtt'), bpm: f('.mbpm') }; })()`);
    expect(sz.w === 44 && sz.h === 60 && sz.chord === 14 && sz.title === 16 && sz.bpm === 12, `tamanos: ${JSON.stringify(sz)}`);
    await p.eval(`document.querySelector('.mo-lyrics').click()`);
    expect(await p.eval(`document.querySelector('.view.lyr') && document.querySelector('.mo-lyrics').classList.contains('on')`), 'letra no se abre');
    // Letra: 21 px, parte en lineas y nada se sale por la derecha (tampoco la activa, escalada)
    await wait(700);
    const lyf = await p.eval(`(() => { const l = [...document.querySelectorAll('.lylist .cl:not(.ins)')]; return { font: parseFloat(getComputedStyle(l[0]).fontSize), left: l[0].getBoundingClientRect().left, right: Math.max(...l.map((e) => e.getBoundingClientRect().right)) }; })()`);
    expect(lyf.font === 21 && lyf.left === 24 && lyf.right <= 412, `letra: ${JSON.stringify(lyf)}`);
    // Letra: acordes y ⋮ flotantes abajo a la derecha; ⋮ = hoja con karaoke y reprocesar
    await p.waitFor(vis('.lymore'));
    const ly = await p.eval(`(() => { const v = document.querySelector('.view').getBoundingClientRect(), m = document.querySelector('.lymore').getBoundingClientRect();
      return { kar: ${vis('.lyopts .lykar')}, rp: ${vis('.lyopts .lyrp')}, right: v.right - m.right, bottom: v.bottom - m.bottom, w: m.width }; })()`);
    expect(!ly.kar && !ly.rp && ly.w === 40 && Math.abs(ly.right - 20) < 1 && Math.abs(ly.bottom - 20) < 1, `botones de la letra: ${JSON.stringify(ly)}`);
    await p.eval(`document.querySelector('.lymore').click()`);
    await p.waitFor(`document.querySelector('dialog.sheet[open] .lyorow .switch')`);
    expect(await p.eval(`document.querySelectorAll('dialog.sheet .lyorow').length === 2`), 'hoja de la letra sin karaoke y reprocesar');
    await p.eval(`document.querySelector('dialog.sheet').close()`);
    await p.waitFor(`!document.querySelector('dialog.sheet')`);
    await p.eval(`document.querySelector('.mo-lyrics').click()`);
    // Cajon ☰: a la derecha, alto completo
    await p.eval(`document.querySelector('.top .ib').click()`);
    await p.waitFor(`document.querySelector('.pop.menu-pop:not(.leaving)')`);
    await wait(350); // entra deslizando (240 ms)
    const dr = await p.eval(`(() => { const r = document.querySelector('.pop.menu-pop:not(.leaving)').getBoundingClientRect(); return [r.top, Math.round(r.right), Math.round(r.bottom)]; })()`);
    expect(dr[0] === 0 && dr[1] === 412 && dr[2] === 915, `cajon: ${dr}`);
    await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    // Cabecera de bateria: el icono pone en solo todas las piezas
    await p.eval(`document.querySelector('.gsolo').click()`);
    await p.waitFor(`document.querySelector('.menu.rowmenu:not(.leaving)')`);
    await p.eval(`document.querySelector('.menu.rowmenu:not(.leaving) button').click()`);
    const ds = await p.eval(`({ on: document.querySelector('.gsolo').classList.contains('on'), kick: ${P}.stems.find(s => s.stem === 'kick').solo, bass: ${P}.stems.find(s => s.stem === 'bass').solo })`);
    expect(ds.on && ds.kick && !ds.bass, `solo de bateria: ${JSON.stringify(ds)}`);
    await p.eval(`document.querySelector('.gsolo').click()`);
    await p.waitFor(`document.querySelector('.menu.rowmenu:not(.leaving)')`);
    await p.eval(`document.querySelector('.menu.rowmenu:not(.leaving) button').click()`);
    expect(await p.eval(`!${P}.stems.some(s => s.solo)`), 'solo de bateria no se quita');
    expect(await p.eval(`document.querySelectorAll('.view .stem').length === 3`), 'letra no vuelve a la mezcla');
    // Pildora de acordes: diagramas arriba, carrusel abajo; diagramas abiertos y el boton los cierra
    await p.eval(`document.querySelector('.mo-chords').click()`);
    await p.waitFor(`document.querySelector('.cpill')`);
    const pill = await p.eval(`(() => { const [a, b] = [...document.querySelectorAll('.cpill .mo')].map(x => x.getBoundingClientRect().top); return a < b; })()`);
    expect(pill, 'diagramas no estan arriba en la pildora');
    await p.eval(`document.querySelector('.cpill .mo').click()`);
    // Diagramas a 412x800 (con la barra del navegador): la zona no pisa el mastil
    await p.size(412, 800);
    await p.waitFor(`document.querySelector('.cdcard canvas')?.clientHeight > 0`, 5000);
    await wait(500);
    const dg = await p.eval(`(() => { const r = (e) => e.getBoundingClientRect(), segs = [...document.querySelectorAll('.cdsel .seg')], cv = document.querySelector('.cdcard canvas'), n = document.querySelector('.cdname b');
      return { zoneTop: r(segs.at(-1)).top, cvBottom: r(cv).bottom, cvH: r(cv).height, name: parseFloat(getComputedStyle(n).fontSize), zoneBtn: parseFloat(getComputedStyle(segs.at(-1).querySelector('button')).fontSize), segH: r(segs[0]).height }; })()`);
    expect(dg.cvBottom <= dg.zoneTop && dg.cvH >= 120 && dg.name === 28 && dg.zoneBtn === 11 && dg.segH === 30, `diagramas: ${JSON.stringify(dg)}`);
    await p.size(412, 915);
    await p.waitFor(`document.querySelector('.view.chv .cdg')`);
    expect(await p.eval(`${vis('.mstrip .strip')} && !${vis('.cdside')}`), 'diagramas: tira arriba y sin vocabulario');
    await p.eval(`document.querySelector('.mo-chords').click()`);
    await p.waitFor(`document.querySelectorAll('.view .stem').length === 3`);
    // Carrusel fuera desde la pildora (por cancion) y de vuelta
    await p.eval(`document.querySelector('.mo-chords').click()`);
    await p.eval(`document.querySelectorAll('.cpill .mo')[1].click()`);
    // Se funde y cierra su altura (120 + 320 ms); luego queda oculto
    expect(await p.eval(`document.querySelector('.mstrip').classList.contains('off') && ${P}.chordsActive === false`), 'carrusel no empieza a ocultarse');
    await wait(520);
    expect(await p.eval(`!${vis('.mstrip')}`), 'carrusel no se oculta');
    await p.eval(`document.querySelector('.mo-chords').click()`);
    await p.eval(`document.querySelectorAll('.cpill .mo')[1].click()`);
    expect(await p.eval(`${vis('.mstrip .strip')} && ${P}.chordsActive`), 'carrusel no vuelve');
    // Hoja de tono: regla con teclado; restaurar anima hasta 0
    await p.eval(`document.querySelector('.mo-pitch').click()`);
    await p.waitFor(`document.querySelector('dialog.sheet[open] canvas.ruler')`);
    await p.eval(`(() => { const r = document.querySelector('dialog.sheet canvas.ruler'); r.focus(); for (let i = 0; i < 2; i++) r.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); })()`);
    expect(await p.eval(`${P}.pitch === 2 && document.querySelector('dialog.sheet .rval').textContent === '+2' && document.querySelector('.mo-pitch').classList.contains('on')`), 'tono +2 desde la regla');
    await p.eval(`document.querySelector('dialog.sheet .rrs').click()`);
    await p.waitFor(`${P}.pitch === 0`, 3000);
    await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); document.querySelector('dialog.sheet').close()`);
    await p.waitFor(`!document.querySelector('dialog.sheet')`);
    // Hoja del metronomo: apagado atenua; encendido, balance, velocidad y "esta parte va a"
    await p.eval(`document.querySelector('.mo-metro').click()`);
    await p.waitFor(`document.querySelector('dialog.sheet[open] .switch')`);
    // Puede venir encendido de la mezcla guardada por otra prueba: se parte de apagado
    if (await p.eval(`${P}.metroOn`)) await p.eval(`document.querySelector('dialog.sheet .switch').click()`);
    const off = await p.eval(`document.querySelector('dialog.sheet .seg button').disabled`);
    await p.eval(`document.querySelector('dialog.sheet .switch').click()`);
    const metro = await p.eval(`(() => { const d = document.querySelector('dialog.sheet'); const pan = d.querySelectorAll('input[type=range]')[1];
      pan.value = '-40'; pan.dispatchEvent(new Event('input', { bubbles: true }));
      const r = d.querySelector('canvas.ruler'); r.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      return { on: ${P}.metroOn, en: !d.querySelector('.seg button').disabled, pan: ${P}.metroPan, bpm: ${P}.targetBpm, val: d.querySelector('.rval').textContent, hud: d.querySelector('.hud').textContent,
        btn: document.querySelector('.mo-metro').classList.contains('on') }; })()`);
    expect(off && metro.on && metro.en && metro.pan === -40 && metro.bpm === 119 && metro.val === '119 BPM' && metro.btn, `metronomo: ${JSON.stringify({ off, ...metro })}`);
    expect(metro.hud === 'Esta parte de la canción va a 120 BPM', `hud: ${metro.hud}`);
    await p.eval(`document.querySelector('dialog.sheet').close()`);
    await p.waitFor(`!document.querySelector('dialog.sheet')`);
    // Pulsacion larga del metronomo = apagar sin abrir la hoja
    const mb = await p.eval(`(() => { const r = document.querySelector('.mo-metro').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mb[0], y: mb[1], button: 'left', clickCount: 1 });
    await wait(1000); // mas que LONG_PRESS_MS (450) con margen para la carga
    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mb[0], y: mb[1], button: 'left', clickCount: 1 });
    await wait(200);
    const lp = await p.eval(`({ on: ${P}.metroOn, sheet: !!document.querySelector('dialog.sheet') })`);
    expect(!lp.on && !lp.sheet, `pulsacion larga: ${JSON.stringify(lp)}`);
    // Icono del stem: menu Solo / Silenciar; solo = acento, el resto atenuado
    await p.eval(`document.querySelector('.stem .s.btn-ic').click()`);
    await p.waitFor(`document.querySelector('.menu.rowmenu:not(.leaving)')`);
    await p.eval(`document.querySelector('.menu.rowmenu:not(.leaving) button').click()`);
    const solo = await p.eval(`[...document.querySelectorAll('.stem')].map(r => (r.classList.contains('soloed') ? 'S' : '') + (r.classList.contains('soloout') ? 'o' : '')).join(',')`);
    expect(solo === 'S,o,o', `solo: ${solo}`);
    await p.eval(`document.querySelector('.stem .s.btn-ic').click()`);
    await p.waitFor(`document.querySelector('.menu.rowmenu:not(.leaving)')`);
    await p.eval(`document.querySelector('.menu.rowmenu:not(.leaving) button').click()`);
    // ⋮ = hoja del stem con balance y FX
    await p.eval(`document.querySelector('.stem .mmore').click()`);
    await p.waitFor(`document.querySelector('dialog.sheet.in .fxpanel')`);
    await wait(300); // la hoja termina de subir
    const sh = await p.eval(`(() => { const d = document.querySelector('dialog.sheet').getBoundingClientRect(); return [d.bottom <= innerHeight + 0.5, d.left >= 0, d.right <= innerWidth + 0.5, document.querySelectorAll('dialog.sheet input[type=range]').length]; })()`);
    expect(sh[0] && sh[1] && sh[2] && sh[3] === 4, `hoja del stem: ${sh}`);
    await p.eval(`document.querySelector('dialog.sheet').close()`);
    // Repetir: acento salvo apagado
    await p.eval(`document.querySelector('.mo-repeat').click()`);
    expect(await p.eval(`${P}.repeat === 1 && document.querySelector('.mo-repeat').classList.contains('on')`), 'repetir');
    await p.eval(`document.querySelector('.mo-repeat').click(); document.querySelector('.mo-repeat').click()`);
    // Escritorio otra vez: pestanas y barra de ajustes de vuelta
    await p.size(1440, 900);
    await p.waitFor(`!document.querySelector('.app.mob')`);
    expect(await p.eval(`${vis('.vbar')} && ${vis('.pbar .acts')} && !${vis('.mopts')} && !${vis('.mstrip')}`), 'escritorio tras el reproductor movil');
    return `${lay.opts} botones, ${lay.bpm}, solo ${solo}, hud "${metro.hud}"`;
  } finally {
    await p.eval(`document.querySelector('dialog.sheet')?.close()`).catch(() => {});
    await p.size(1440, 900);
  }
});

test('movil: panel de baile de la escena como Android (botones a la izquierda, tarjeta al lado, plegable)', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const box = `(s) => { const r = document.querySelector(s).getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; }`;
  try {
    await p.size(412, 915);
    await p.eval(`localStorage.setItem('fision.onboarding', JSON.stringify({ library: true, player: true }))`);
    await p.goto(c.url);
    await p.waitFor(`document.querySelector('.app.mob') && document.querySelectorAll('.dr').length === 3`, 20000);
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelector('.app.onplayer') && document.querySelectorAll('.stem').length === 3 && !document.querySelector('canvas.curtain-c')`, 20000);
    await p.eval(`document.querySelector('.mo-3d').click()`);
    await p.waitFor(`document.querySelector('.d3 canvas') && !document.querySelector('.d3 .d3load')`, 20000);
    // Leyenda: en el dialogo de info, no sobre la vista (audio3d_info_dialog)
    await p.eval(`document.querySelector('.d3 .d3i').click()`);
    await p.waitFor(`document.querySelector('dialog.info3d')`, 3000);
    const info = await p.eval(`({ over: !!document.querySelector('.d3 .d3legend'), lines: [...document.querySelectorAll('dialog.info3d .i3lg li')].map((l) => l.textContent), bold: [...document.querySelectorAll('dialog.info3d .i3lg li')].every((l) => l.querySelector('b')?.textContent), body: document.querySelector('dialog.info3d p').textContent, sep: !!document.querySelector('dialog.info3d hr') })`);
    expect(!info.over && info.lines.length === 5 && info.bold && info.sep && info.body.length > 40 && !JSON.stringify(info).includes('<') && /Tocar|Toque|Tap/.test(info.lines[1]), `info: ${JSON.stringify(info)}`);
    await p.eval(`document.querySelector('dialog.info3d .xbtn').click()`);
    await p.eval(`document.querySelector('.d3 .switch').click()`);
    // Con todo en su sitio, el reset no se ve pero guarda el hueco: el boton de baile no salta
    const idle = await p.eval(`(${box})('.d3btns .d3btn')`);
    await p.eval(`document.querySelector('.d3btns .d3btn').click()`);
    await p.waitFor(`document.querySelector('dialog.dance')`, 3000);
    await p.eval(`document.querySelector('dialog.dance .btn').click()`);
    await p.waitFor(`document.querySelector('.d3panel:not([hidden]) .dbody')`, 3000);
    await wait(100);
    const m = await p.eval(`(() => { const b = ${box}; return { d3: b('.d3'), dance: b('.d3btns .d3btn'), reset: b('.d3btns .d3btn:last-child'), panel: b('.d3panel') }; })()`);
    expect(Math.abs(m.dance.t - idle.t) < 1, `el boton de baile salta: ${idle.t} -> ${m.dance.t}`);
    expect(m.dance.w === 48 && m.reset.w === 48 && Math.abs(m.reset.t - m.dance.b - 6) < 1, `botones: ${JSON.stringify([m.dance, m.reset])}`);
    expect(Math.abs(m.dance.l - 16) < 1 && Math.abs(m.d3.b - m.reset.b - 16) < 1, `columna fuera de sitio: ${JSON.stringify(m)}`);
    expect(Math.abs(m.panel.l - m.dance.r - 12) < 1 && Math.abs(m.d3.r - m.panel.r - 16) < 1, `la tarjeta no va al lado: ${JSON.stringify(m.panel)}`);
    expect(Math.abs(m.panel.t - m.dance.t) < 1 && Math.abs(m.panel.b - m.reset.b) < 1, `la tarjeta no mide lo que los botones: ${JSON.stringify(m)}`);
    // Pestanas sobre pildora de acento, que se desliza; nada sale de la tarjeta
    const fits = `(() => { const P = document.querySelector('.d3panel').getBoundingClientRect(); return [...document.querySelectorAll('.d3panel .seg button, .d3panel .drow input, .d3panel .fxv')].every((e) => { const r = e.getBoundingClientRect(); return r.left >= P.left - .5 && r.right <= P.right + .5 && r.top >= P.top - .5 && r.bottom <= P.bottom + .5 && e.scrollWidth <= e.clientWidth + 1; }); })()`;
    expect(await p.eval(fits), 'algo se sale de la tarjeta');
    const pill = () => p.eval(`(() => { const a = document.querySelector('.d3panel .dpill').getBoundingClientRect(), o = document.querySelector('.d3panel .seg button[aria-checked=true]').getBoundingClientRect(); return { dx: a.left - o.left, dw: a.width - o.width, bg: getComputedStyle(document.querySelector('.d3panel .dpill')).backgroundColor, ac: getComputedStyle(document.querySelector('.d3panel')).getPropertyValue('--accent') }; })()`);
    const p0 = await pill();
    expect(Math.abs(p0.dx) < 1 && Math.abs(p0.dw) < 1, `la pildora no esta bajo la pestana: ${JSON.stringify(p0)}`);
    await p.eval(`document.querySelectorAll('.d3panel .seg button')[1].click()`);
    await wait(60);
    expect(Math.abs((await pill()).dx) > 1, 'la pildora no se desliza');
    await wait(320);
    const p1 = await pill();
    expect(Math.abs(p1.dx) < 1, `la pildora no llega: ${p1.dx}`);
    expect(await p.eval(fits), 'algo se sale de la tarjeta en Distancia');
    // Chevron: pliega a 32 px y abre
    await p.eval(`document.querySelector('.d3panel .dchev').click()`);
    // Transicion de 280 ms: con la escena 3D pintando puede tardar algo mas; se espera al final, no un tiempo fijo
    await p.waitFor(`Math.abs(document.querySelector('.d3panel').getBoundingClientRect().width - 32) < 1`, 2000).catch(() => {});
    await wait(300); // fundido del cuerpo
    const f = await p.eval(`({ w: document.querySelector('.d3panel').getBoundingClientRect().width, body: document.querySelector('.d3panel .dbody').checkVisibility({ visibilityProperty: true }) })`);
    expect(Math.abs(f.w - 32) < 1 && !f.body, `plegado: ${JSON.stringify(f)}`);
    await p.eval(`document.querySelectorAll('.d3panel .dchev')[0].click()`);
    await p.waitFor(`Math.abs(document.querySelector('.d3panel').getBoundingClientRect().width - ${m.panel.w}) < 1`, 2000).catch(() => {});
    expect(Math.abs((await p.eval(`(${box})('.d3panel')`)).w - m.panel.w) < 1, 'no vuelve a abrirse');
    // Parar el baile sigue funcionando
    await p.eval(`document.querySelector('.d3btns .d3btn').click()`);
    expect(await p.eval(`document.querySelector('.d3panel').hidden`), 'el panel no se va al parar');
    return `panel ${Math.round(m.panel.w)}x${Math.round(m.panel.h)}`;
  } finally {
    await p.eval(`if (document.querySelector('.main').player?.audio3d) document.querySelector('.d3 .d3head .switch')?.click()`).catch(() => {});
    await wait(600); // la mezcla se guarda 400 ms despues del cambio
    await p.size(1440, 900);
  }
});

test('movil: vista plana como Android (cabeza abajo, iconos 44 sin disco, panel de baile con pestanas)', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await p.size(412, 915);
    await p.eval(`(() => { const s = JSON.parse(localStorage.getItem('fision.settings') || '{}'); s.audio3dScene = false; localStorage.setItem('fision.settings', JSON.stringify(s)); localStorage.setItem('fision.onboarding', JSON.stringify({ library: true, player: true })); })()`);
    await p.goto(c.url);
    await p.waitFor(`document.querySelector('.app.mob') && document.querySelectorAll('.dr').length === 3`, 20000);
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelector('.app.onplayer') && document.querySelectorAll('.stem').length === 3 && !document.querySelector('canvas.curtain-c')`, 20000);
    await p.eval(`document.querySelector('.mo-3d').click()`);
    await p.waitFor(`document.querySelectorAll('.f3 .f3ic').length === 3 && document.querySelector('.f3 .f3head')?.naturalWidth > 0`, 10000);
    await p.eval(`document.querySelector('.f3 .d3head .switch').click()`);
    await wait(600); // fin de la transicion de vista
    const m = await p.eval(`(() => { const v = document.querySelector('.f3').getBoundingClientRect(), r = document.querySelector('.f3head').getBoundingClientRect(), b = document.querySelector('.f3ic'), cs = getComputedStyle(b); return { v: v.height, headW: r.width, headFromBottom: v.bottom - (r.top + r.height / 2), icon: b.offsetWidth, bg: cs.backgroundColor, ringless: cs.boxShadow === 'none', r: document.querySelector('.f3').flat3d.g.r, w: v.width }; })()`);
    expect(m.headW === 150 && Math.abs(m.headFromBottom - 265) < 1, `cabeza: ${JSON.stringify(m)}`);
    expect(m.icon === 44 && m.bg === 'rgba(0, 0, 0, 0)' && m.ringless, `icono: ${JSON.stringify(m)}`);
    expect(Math.abs(m.r - m.w * 0.35) < 1, `radio: ${m.r}`);
    // Ningun icono baila sobre la fila inferior ni la cabecera
    await p.eval(`document.querySelector('.f3 .d3btns .d3btn').click()`);
    await p.waitFor(`document.querySelector('dialog.dance')`, 3000);
    await p.eval(`document.querySelector('dialog.dance .btn').click()`);
    await p.waitFor(`document.querySelector('.f3dance:not([hidden]) .dtabs')`, 3000);
    const tr = await p.eval(`getComputedStyle(document.querySelector('.f3dance .dtabs')).backgroundColor`);
    expect(tr === 'rgb(45, 40, 34)', `pista de pestanas: ${tr}`);
    await p.eval(`(() => { const r = document.querySelectorAll('.f3dance .seg button')[1]; r.click(); })()`);
    await p.eval(`(() => { const r = document.querySelector('.f3dance input'); r.value = r.max; r.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const bad = await p.eval(`new Promise((done) => { const row = document.querySelector('.f3 .d3bottom').getBoundingClientRect(), h = document.querySelector('.f3 .d3head').getBoundingClientRect(); let n = 0, worst = 0; const t0 = performance.now(); const f = () => { for (const b of document.querySelectorAll('.f3ic')) { const r = b.getBoundingClientRect(), cy = r.top + r.height / 2; worst = Math.max(worst, cy - row.top, h.bottom - cy); } if (++n < 40) requestAnimationFrame(f); else done(worst); }; f(); })`);
    expect(bad <= 0, `un icono invade los controles: ${bad.toFixed(1)} px`);
    await p.eval(`document.querySelector('.f3 .d3btns .d3btn').click()`);
    return `cabeza ${m.headW} px a ${Math.round(m.headFromBottom)} del borde, radio ${Math.round(m.r)}`;
  } finally {
    await p.eval(`if (document.querySelector('.main').player?.audio3d) document.querySelector('.d3 .d3head .switch')?.click()`).catch(() => {});
    await wait(600); // la mezcla se guarda 400 ms despues del cambio
    await p.eval(`(() => { const s = JSON.parse(localStorage.getItem('fision.settings') || '{}'); s.audio3dScene = true; localStorage.setItem('fision.settings', JSON.stringify(s)); })()`).catch(() => {});
    await p.size(1440, 900);
  }
});

test('fondo animado: el pulso sigue a las secciones de la bateria y el mapa queda guardado con la cancion', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const P = `document.querySelector('.main').player`;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const setNebula = (on) => p.eval(`(() => { const s = JSON.parse(localStorage.getItem('fision.settings') || '{}'); s.nebula = ${on}; localStorage.setItem('fision.settings', JSON.stringify(s)); })()`);
  const mapFile = `(async () => { const r = await navigator.storage.getDirectory(); for await (const [n, acc] of r.entries()) { if (!n.startsWith('acc_')) continue; for await (const [h, d] of acc.entries()) { if (d.kind !== 'directory') continue; try { return await (await (await d.getFileHandle('pulse_map.txt')).getFile()).text(); } catch {} } } return null; })()`;
  const open = async () => {
    await p.goto(c.url);
    await p.waitFor(`document.querySelectorAll('.dr').length === 3`, 20000);
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelectorAll('.stem').length === 3 && !document.querySelector('canvas.curtain-c')`, 20000);
  };
  const clear = `(async () => { const r = await navigator.storage.getDirectory(); for await (const [n, acc] of r.entries()) { if (!n.startsWith('acc_')) continue; for await (const [h, d] of acc.entries()) { if (d.kind === 'directory') await d.removeEntry('pulse_map.txt').catch(() => {}); } } })()`;
  try {
    // Apagado: no se mide nada
    await p.eval(clear);
    await setNebula(false);
    await open();
    await wait(1200);
    expect((await p.eval(mapFile)) === null, 'con el fondo apagado no se mide');
    // Encendido: se mide en segundo plano y se guarda
    await setNebula(true);
    await open();
    let txt = null;
    for (let k = 0; k < 60 && !txt; k++) { txt = await p.eval(mapFile); if (!txt) await wait(250); }
    expect(!!txt && txt.startsWith('1 ') && txt.trim().split('\n').length === 2, `mapa guardado: ${txt}`);
    const spy = () => p.eval(`(() => { const n = document.querySelector('canvas.nebula').nebula; window.__beats = []; const b = n.beat.bind(n); n.beat = (k) => { window.__beats.push(k); b(k); }; })()`);
    await spy();
    const during = async (ms, secs) => { await p.eval(`${P}.seek(${ms}); window.__beats.length = 0; ${P}.playing || document.querySelector('.play')?.click()`); await wait(secs * 1000); return p.eval(`[...window.__beats]`); };
    // Seccion floja: quieto
    const quiet = await during(500, 2.5);
    expect(quiet.length === 0, `seccion floja: ${quiet}`);
    // Rampa: pulsa con menos fuerza
    const ramp = await during(7000, 1.5);
    expect(ramp.length > 0 && ramp.every((k) => k > 0 && k < 0.8), `rampa: ${ramp}`);
    // Seccion fuerte: las fuerzas normales
    const loud = await during(13000, 2);
    expect(loud.length > 1 && loud.every((k) => k === 0.35 || k === 0.9), `fuerte: ${loud}`);
    // Segunda apertura: de la cache, sin volver a medir (la fecha del fichero no cambia)
    const stamp = `(async () => { const r = await navigator.storage.getDirectory(); for await (const [n, acc] of r.entries()) { if (!n.startsWith('acc_')) continue; for await (const [h, d] of acc.entries()) { if (d.kind !== 'directory') continue; try { return (await (await d.getFileHandle('pulse_map.txt')).getFile()).lastModified; } catch {} } } return 0; })()`;
    const t0 = await p.eval(stamp);
    await open();
    await wait(1500);
    expect(t0 > 0 && (await p.eval(stamp)) === t0, 'la segunda apertura ha vuelto a medir');
    await spy();
    const again = await during(500, 2);
    expect(again.length === 0, `la cache no aplica: ${again}`);
    return `${txt.trim().split('\n')[1]}; flojo 0 pulsos, rampa ${ramp.map((k) => k.toFixed(2))}, fuerte ${loud.length}`;
  } finally {
    await setNebula(false).catch(() => {});
    await p.goto(c.url).catch(() => {});
    await p.waitFor(`document.querySelectorAll('.dr').length === 3`, 20000).catch(() => {});
  }
});

test('movil (Android 3.4.0): letra con controles plegables, reloj al arrastrar, tira con velocidad por distancia, nota instrumental en blanco', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const P = `document.querySelector('.main').player`;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const box = (sel) => `(() => { const e = document.querySelector('${sel}'); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height, op: +getComputedStyle(e).opacity, vis: e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) }; })()`;
  try {
    await p.size(412, 915);
    await p.eval(`localStorage.setItem('fision.onboarding', JSON.stringify({ library: true, player: true })); localStorage.setItem('fision.lyrics_karaoke_mode', '1')`);
    await p.goto(c.url);
    await p.waitFor(`document.querySelector('.app.mob') && document.querySelectorAll('.dr').length === 3`, 20000);
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelector('.app.onplayer') && document.querySelectorAll('.stem').length === 3 && !document.querySelector('canvas.curtain-c')`, 20000);
    await p.waitFor(`document.querySelector('.mstrip .c.now')`, 5000);

    // Tira: un salto largo tarda segun las celdas recorridas (150..800 ms); el paso de un beat, poco (80..200 ms)
    const dur = () => p.eval(`parseFloat(getComputedStyle(document.querySelector('.mstrip .strip-track')).transitionDuration) * 1000`);
    await p.eval(`${P}.seek(15000)`);
    await wait(150);
    const far = await dur();
    expect(far > 300 && far <= 800, `salto largo: ${far} ms`);
    await wait(700);
    const step = await dur();
    expect(step >= 80 && step <= 200, `un beat: ${step} ms`);

    // Reloj: mientras se arrastra la barra muestra el tiempo del dedo, no el de la cancion
    await p.eval(`(() => { const r = document.querySelector('.pbar .seek input'); r.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); r.value = 500; r.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(600);
    const clock = await p.eval(`document.querySelector('.pbar .seek .meta span').textContent`);
    await p.eval(`(() => { const r = document.querySelector('.pbar .seek input'); r.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    expect(clock === '00:10', `reloj al arrastrar: ${clock}`);

    // Letra
    await p.eval(`document.querySelector('.mo-lyrics').click()`);
    await p.waitFor(`document.querySelectorAll('.lyrics .cl').length >= 4`, 10000);
    await wait(600);
    // Nota instrumental activa en blanco aunque haya karaoke
    await p.eval(`${P}.seek(7000)`);
    await p.waitFor(`document.querySelector('.lyrics .cl.ins.now')`, 3000);
    await wait(600);
    const note = await p.eval(`getComputedStyle(document.querySelector('.lyrics .cl.ins.now')).color`);
    expect(note === 'rgb(255, 255, 255)', `nota instrumental: ${note}`);
    await p.eval(`${P}.seek(500)`);
    await wait(700);

    const open = await p.eval(`({ bar: (${box('.pbar')}), lyr: (${box('.lyrics')}), play: (${box('.pbar .play')}) })`);
    const wheel = async (dy, n = 4) => { const l = open.lyr; for (let k = 0; k < n; k++) { await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: l.l + l.w / 2, y: l.t + l.h / 2, deltaX: 0, deltaY: dy }); await wait(60); } await wait(450); };
    // Bajar leyendo: los controles se pliegan a la fila del transporte en una pildora; vuelve el boton de la letra
    await wheel(60);
    const f = await p.eval(`({ bar: (${box('.pbar')}), lyr: (${box('.lyrics')}), play: (${box('.pbar .play')}), bpm: (${box('.mbpm')}), seek: (${box('.pbar .seek')}), opts: (${box('.mopts')}),
      pill: +getComputedStyle(document.querySelector('.pbar .btns'), '::before').opacity, close: (${box('.lyclose')}),
      closeBg: getComputedStyle(document.querySelector('.lyclose')).backgroundColor, accent: getComputedStyle(document.querySelector('.main')).getPropertyValue('--accent').trim() })`);
    expect(f.bpm.h < 1 && f.seek.h < 1 && f.opts.h < 1 && !f.bpm.vis && !f.opts.vis, `plegado: ${JSON.stringify({ bpm: f.bpm, seek: f.seek, opts: f.opts })}`);
    expect(f.pill === 1 && Math.abs(f.play.w - open.play.w * 0.8) < 1, `pildora ${f.pill}, play ${open.play.w} -> ${f.play.w}`);
    expect(f.lyr.h > open.lyr.h + 100 && f.bar.h < open.bar.h - 100, `la letra no gana sitio: ${open.lyr.h} -> ${f.lyr.h}, panel ${open.bar.h} -> ${f.bar.h}`);
    expect(f.close?.vis && f.close.w === 40 && Math.abs(f.close.l - 20) < 1 && Math.abs(f.lyr.b - f.close.b - 20) < 1.5 && f.closeBg !== 'rgba(0, 0, 0, 0)', `boton cerrar: ${JSON.stringify(f.close)} ${f.closeBg}`);
    // Subir: se despliegan
    await wheel(-60);
    const u = await p.eval(`({ bpm: (${box('.mbpm')}), close: (${box('.lyclose')}), pill: +getComputedStyle(document.querySelector('.pbar .btns'), '::before').opacity })`);
    expect(u.bpm.vis && u.bpm.h > 5 && !u.close?.vis && u.pill === 0, `desplegado: ${JSON.stringify(u)}`);
    // Plegar y cerrar la letra con el boton: mezcla y controles desplegados
    await wheel(60);
    await p.eval(`document.querySelector('.lyclose').click()`);
    await wait(500);
    const back = await p.eval(`({ view: !!document.querySelector('.view .lyrics'), bpm: (${box('.mbpm')}), opts: (${box('.mopts')}) })`);
    expect(!back.view && back.bpm.vis && back.opts.h > 20, `cerrar: ${JSON.stringify(back)}`);
    return `tira ${Math.round(far)} / ${Math.round(step)} ms, panel ${Math.round(open.bar.h)} -> ${Math.round(f.bar.h)} px`;
  } finally {
    await p.eval(`localStorage.setItem('fision.lyrics_karaoke_mode', '0')`).catch(() => {});
    await p.size(1440, 900);
  }
});

test('accesibilidad: region principal, encabezados, foco del buscador y celdas de acorde con nombre', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Visible y con nombre accesible (lo minimo: texto, aria-label o alt de su imagen)
  const scan = `(() => {
    const vis = (e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const named = (e) => !!((e.getAttribute('aria-label') || e.textContent || '').trim() || e.querySelector('img[alt]:not([alt=""])'));
    const heads = [...document.querySelectorAll('h1, h2')].filter(vis).map((x) => x.tagName + ':' + (x.textContent.trim() || x.querySelector('img')?.alt || ''));
    const mains = [...document.querySelectorAll('main')].filter(vis).length;
    const unnamed = [...document.querySelectorAll('button, [role=listitem]')].filter((e) => vis(e) && e.getAttribute('aria-hidden') !== 'true' && !e.closest('[aria-hidden=true]') && !named(e)).map((e) => e.className);
    return { heads, mains, unnamed: [...new Set(unnamed)] };
  })()`;
  try {
    await p.size(1440, 900);
    await p.goto(c.url);
    await p.eval(`localStorage.setItem('fision.onboarding', JSON.stringify({ library: true, player: true }))`);
    await p.goto(c.url);
    await p.waitFor(`document.querySelectorAll('.dr').length === 3`, 20000);
    await wait(300);
    const idle = await p.eval(scan);
    expect(idle.mains === 1, `centro vacio: ${idle.mains} main`);
    // Foco del buscador: algo visible cambia al enfocarlo
    const ring = () => p.eval(`(() => { const f = document.querySelector('.pane .find'); const s = getComputedStyle(f); return s.boxShadow + '|' + s.outlineStyle; })()`);
    const before = await ring();
    await p.eval(`document.querySelector('.pane .find input').focus()`);
    const after = await ring();
    expect(before !== after && after.includes('rgb'), `buscador sin foco visible: ${before} -> ${after}`);
    await p.eval(`document.activeElement.blur()`);
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelectorAll('.stem').length === 3 && !document.querySelector('canvas.curtain-c')`, 20000);
    await wait(500);
    const d = await p.eval(scan);
    expect(d.mains === 1, `reproductor: ${d.mains} main`);
    expect(d.heads.filter((x) => x.startsWith('H1')).length === 1 && d.heads.includes('H2:Cancion buena') && d.heads.some((x) => x.startsWith('H2:') && x !== 'H2:Cancion buena'), `encabezados escritorio: ${d.heads}`);
    expect(!d.unnamed.length, `sin nombre en escritorio: ${d.unnamed}`);
    await p.size(412, 915);
    await p.goto(c.url);
    await p.waitFor(`document.querySelector('.app.mob') && document.querySelectorAll('.dr').length === 3`, 20000);
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelector('.app.onplayer') && !document.querySelector('canvas.curtain-c') && document.querySelector('.mstrip .c.now')`, 20000);
    await wait(500);
    const m = await p.eval(scan);
    expect(m.mains === 1 && m.heads.some((x) => x.startsWith('H2:')), `encabezados movil: ${m.heads}, ${m.mains} main`);
    expect(!m.unnamed.length, `sin nombre en movil: ${m.unnamed}`);
    return `escritorio ${d.heads.join(', ')}; movil ${m.heads.join(', ')}`;
  } finally {
    await p.size(1440, 900);
  }
});

test('movil: zona tactil de 44 px como minimo en los botones pequenos', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const p = c.page;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Zona que responde al dedo: desde el centro hacia fuera hasta que elementFromPoint deja de dar el boton
  const hit = (sels) => p.eval(`(() => { const out = {};
    for (const sel of ${JSON.stringify(sels)}) {
      const e = [...document.querySelectorAll(sel)].find((x) => x.checkVisibility()); if (!e) { out[sel] = null; continue; }
      const r = e.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const ok = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === e || e.contains(t)); };
      const reach = (dx, dy) => { let k = 0; while (k < 60 && ok(cx + dx * (k + 1), cy + dy * (k + 1))) k++; return k; };
      out[sel] = { w: reach(-1, 0) + reach(1, 0) + 1, h: reach(0, -1) + reach(0, 1) + 1, vw: Math.round(r.width), vh: Math.round(r.height) };
    }
    return out; })()`);
  try {
    await p.size(412, 915);
    await p.goto(c.url);
    await p.eval(`localStorage.setItem('fision.onboarding', JSON.stringify({ library: true, player: true }))`);
    await p.goto(c.url);
    await p.waitFor(`document.querySelector('.app.mob') && document.querySelectorAll('.dr').length === 3`, 20000);
    await wait(300);
    const lib = await hit(['.mav', '.msort', '.drw .more']);
    await p.eval(`[...document.querySelectorAll('.dr')].find(r => r.textContent.includes('Cancion buena')).click()`);
    await p.waitFor(`document.querySelector('.app.onplayer') && !document.querySelector('canvas.curtain-c') && document.querySelectorAll('.stem').length === 3`, 20000);
    await wait(800);
    const pl = await hit(['.stem .s.btn-ic', '.stem .rs', '.mmore']);
    const all = { ...lib, ...pl };
    const bad = Object.entries(all).filter(([, v]) => !v || v.w < 44 || v.h < 44);
    expect(!bad.length, `zona tactil pequena: ${JSON.stringify(Object.fromEntries(bad))}`);
    // El dibujo no cambia: mismo tamano visible
    expect(all['.stem .rs'].vw === 26 && all['.mmore'].vw === 30 && all['.msort'].vw === 32, `tamano visible cambiado: ${JSON.stringify(all)}`);
    return Object.entries(all).map(([k, v]) => `${k} ${v.vw}->${v.w}x${v.h}`).join(', ');
  } finally {
    await p.size(1440, 900);
  }
});

test('sin excepciones en la pagina', async () => {
  const c = await setup(); if (c.skip) return c.skip;
  const errs = [...c.page.errors];
  await c.close(); ctx = { skip: 'skip — cerrado' };
  expect(!errs.length, errs.join(' | '));
});
