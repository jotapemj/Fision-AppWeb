// Subir y reprocesar sin red: config_json rico, presets -> personalizada, prefill y errores por codigo.
import { test, expect } from './lib/harness.mjs';
import { newSep, isSelected, tapTile, tapVariant, buildConfig, sepFromConfig, checkFile, uploadErrorKey, reprocessErrorKey, jobErrorKey, fileMeta, restKey } from '../src/library/importConfig.ts';

test('presets clasicos y device por GPU; acordes siempre btc', () => {
  const s = newSep();
  const a = JSON.stringify(buildConfig(s, true));
  s.mode = '2stem';
  const b = JSON.stringify(buildConfig(s, false));
  expect(a === '{"sep":{"mode":"classic","preset":"4stem","sep_mode":4},"device":"cuda","chords":"btc"}', a);
  expect(b === '{"sep":{"mode":"classic","preset":"2stem","sep_mode":2},"device":"cpu","chords":"btc"}' && restKey(s) === 'title_accompaniment', b);
});

test('tocar un tile en un preset pasa a personalizada desde sus stems; variantes; voces bloqueadas', () => {
  const s = newSep();
  tapTile(s, 'vocals');
  expect(s.mode === '4stem', 'voces no se tocan');
  tapTile(s, 'guitar');
  expect(s.mode === 'custom' && ['vocals', 'bass', 'drums', 'guitar'].every((x) => isSelected(s, x)) && !isSelected(s, 'piano'), [...s.custom].join());
  tapTile(s, 'bass');
  tapVariant(s, 'drums', true); tapVariant(s, 'vocals', true); tapTile(s, 'winds');
  const c = buildConfig(s, true).sep;
  expect(JSON.stringify(c) === '{"mode":"personalized","vocals":"split","stems":{"guitar":{"enabled":true},"bass":{"enabled":false},"drums":{"enabled":true,"variant":"split"},"piano":{"enabled":false},"brass":{"enabled":true}}}', JSON.stringify(c));
  // Variante igual a la que ya se ve en un preset: sigue siendo preset
  const p = newSep(); tapVariant(p, 'drums', false);
  expect(p.mode === '4stem', 'variante igual no cambia el preset');
  // Ida y vuelta por el config guardado
  const back = sepFromConfig(buildConfig(s, true));
  expect(back.mode === 'custom' && back.vocalsSplit && back.drumsSplit && back.custom.has('winds') && !back.custom.has('bass'), 'prefill');
  expect(sepFromConfig({ sep: { mode: 'classic', sep_mode: 2 } }).mode === '2stem' && sepFromConfig(null).mode === '4stem', 'prefill clasico / sin config');
});

test('comprobaciones antes de subir y textos por estado y codigo', () => {
  const k = [checkFile('a.txt', 10, 60), checkFile('a.MP3', 0, null), checkFile('a.flac', 300 * 1024 * 1024, 60), checkFile('a.ogg', 1000, 9), checkFile('a.wav', 1000, null)];
  expect(JSON.stringify(k) === JSON.stringify([['import_err_unsupported_format'], ['import_err_empty'], ['import_err_too_large'], ['import_err_too_short', 15], null]), JSON.stringify(k));
  const u = [uploadErrorKey(415, 'x'), uploadErrorKey(400, 'audio_too_short'), uploadErrorKey(400, 'weird'), uploadErrorKey(429, 'job_limit'), uploadErrorKey(502, 'http_502')];
  expect(JSON.stringify(u) === JSON.stringify([['import_err_unsupported_format'], ['import_err_too_short', 15], ['import_err_internal'], ['err_job_limit'], ['web_upload_failed_status', 502]]), JSON.stringify(u));
  expect(reprocessErrorKey(409)[0] === 'reprocess_busy' && reprocessErrorKey(404)[0] === 'reprocess_missing_input' && jobErrorKey('gpu_busy') === 'job_err_gpu_busy' && jobErrorKey('nuevo') === 'cloud_state_error', 'reproceso y job');
  expect(fileMeta('x.flac', 43 * 1024 * 1024, 355) === '5:55 · FLAC · 43.0 MB' && fileMeta('x.mp3', 1048576, null) === 'MP3 · 1.0 MB', fileMeta('x.flac', 43 * 1024 * 1024, 355));
});

test('trombon (server 3.2.0): solo con soporte, entre piano y vientos, prefill y aviso en vientos', async () => {
  const { setTromboneSupport, windsNoteKey, TILE_STEMS } = await import('../src/library/importConfig.ts');
  expect(TILE_STEMS.indexOf('trombone') === TILE_STEMS.indexOf('piano') + 1 && TILE_STEMS.indexOf('winds') > TILE_STEMS.indexOf('trombone'), TILE_STEMS.join());
  // Server viejo: nunca la clave, ni con false (cambiaria la cache del config)
  const old = newSep(); tapTile(old, 'guitar'); old.custom.add('trombone');
  const oc = JSON.stringify(buildConfig(old, false));
  expect(!oc.includes('trombone') && windsNoteKey(old) === null, oc);
  // Server 3.2.0: la clave va, en su sitio, con true o false
  const s = newSep(); setTromboneSupport(s, true); tapTile(s, 'guitar');
  const off = JSON.stringify(buildConfig(s, false).sep.stems);
  expect(off === '{"guitar":{"enabled":true},"bass":{"enabled":true},"drums":{"enabled":true,"variant":"full"},"piano":{"enabled":false},"trombone":{"enabled":false},"brass":{"enabled":false}}', off);
  tapTile(s, 'trombone');
  expect(buildConfig(s, false).sep.stems.trombone.enabled === true && windsNoteKey(s) === 'import_stem_winds_no_trombone', 'marcado');
  // Presets clasicos: sin trombon
  const p = newSep(); setTromboneSupport(p, true);
  expect(!isSelected(p, 'trombone') && !JSON.stringify(buildConfig(p, true)).includes('trombone'), 'preset');
  // Reprocesar: viene marcado del config; quitar el soporte lo desmarca
  const back = sepFromConfig(buildConfig(s, false));
  expect(back.custom.has('trombone'), 'prefill');
  setTromboneSupport(back, true); setTromboneSupport(back, false);
  expect(!back.custom.has('trombone') && !JSON.stringify(buildConfig(back, false)).includes('trombone'), 'quitar soporte desmarca');
});

test('cuerdas (server 3.3.0): solo con soporte, entre trombon y vientos, sin nota en vientos', async () => {
  const { setTromboneSupport, setStringsSupport, windsNoteKey, TILE_STEMS } = await import('../src/library/importConfig.ts');
  const { supportsStrings } = await import('../src/api/serverVersion.ts');
  expect(TILE_STEMS.indexOf('strings') === TILE_STEMS.indexOf('trombone') + 1 && TILE_STEMS.indexOf('winds') === TILE_STEMS.indexOf('strings') + 1, TILE_STEMS.join());
  expect(JSON.stringify(['3.3.0', '3.2.9', null].map(supportsStrings)) === '[true,false,false]', 'version');
  // Server 3.2.0: trombon si, cuerdas nunca (ni con false)
  const old = newSep(); setTromboneSupport(old, true); tapTile(old, 'guitar'); old.custom.add('strings');
  const oc = JSON.stringify(buildConfig(old, false));
  expect(!oc.includes('strings') && oc.includes('trombone'), oc);
  // Server 3.3.0: la clave va en su sitio
  const s = newSep(); setTromboneSupport(s, true); setStringsSupport(s, true); tapTile(s, 'guitar');
  const off = JSON.stringify(buildConfig(s, false).sep.stems);
  expect(off === '{"guitar":{"enabled":true},"bass":{"enabled":true},"drums":{"enabled":true,"variant":"full"},"piano":{"enabled":false},"trombone":{"enabled":false},"strings":{"enabled":false},"brass":{"enabled":false}}', off);
  tapTile(s, 'strings');
  expect(buildConfig(s, false).sep.stems.strings.enabled === true && windsNoteKey(s) === null, 'marcado sin nota');
  const p = newSep(); setStringsSupport(p, true);
  expect(!isSelected(p, 'strings') && !JSON.stringify(buildConfig(p, true)).includes('strings'), 'preset');
  const back = sepFromConfig(buildConfig(s, false));
  expect(back.custom.has('strings'), 'prefill');
  setStringsSupport(back, true); setStringsSupport(back, false);
  expect(!back.custom.has('strings') && !JSON.stringify(buildConfig(back, false)).includes('strings'), 'quitar soporte desmarca');
});

test('version del server: MAJOR.MINOR.PATCH numerico y rango compatible 2.x-3.x', async () => {
  const { versionAtLeast, isIncompatible, supportedRangeLabel } = await import('../src/api/serverVersion.ts');
  const at = ['3.2.0', '3.10.0', '4.0.0', '3.2.0-rc1', '3.1.9', '2.9.9', '3.2', '', 'abc', null].map((v) => versionAtLeast(v, 3, 2, 0));
  expect(JSON.stringify(at) === '[true,true,true,true,false,false,true,false,false,false]', JSON.stringify(at));
  const inc = ['1.9.0', '2.0.0', '2.1.0', '3.0.0', '3.2.0', '4.0.0', null, 'x'].map(isIncompatible);
  expect(JSON.stringify(inc) === '[true,false,false,false,false,true,false,false]', JSON.stringify(inc));
  expect(supportedRangeLabel() === '2.x–3.x', supportedRangeLabel());
});
