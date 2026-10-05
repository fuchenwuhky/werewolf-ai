'use strict';
// Local assets only. Does not call Gemini, shell out, or read application credentials.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Catalog = require('../web/shared/audio-catalog');
const { validateManifest } = require('../web/shared/audio-player');
const I18N = require('../web/i18n');
const ROOT = path.resolve(__dirname, '..');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const LIMIT = 6 * 1024 * 1024;
function duration(bytes, format) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024) throw Error('AUDIO_SIZE_INVALID');
  if (format === 'wav') {
    if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE'
      || bytes.readUInt32LE(4) !== bytes.length - 8) throw Error('AUDIO_WAV_INVALID');
    let fmt, data;
    for (let i = 12; i + 8 <= bytes.length;) {
      const name = bytes.toString('ascii', i, i + 4), size = bytes.readUInt32LE(i + 4), end = i + 8 + size;
      if (end > bytes.length) throw Error('AUDIO_WAV_INVALID');
      if (name === 'fmt ') { if (fmt || size < 16) throw Error('AUDIO_WAV_INVALID'); fmt = bytes.subarray(i + 8, end); }
      if (name === 'data') { if (data) throw Error('AUDIO_WAV_INVALID'); data = bytes.subarray(i + 8, end); }
      i = end + (size % 2);
    }
    if (!fmt || !data || fmt.readUInt16LE(0) !== 1 || fmt.readUInt16LE(2) !== 1 || fmt.readUInt32LE(4) !== 24000
      || fmt.readUInt32LE(8) !== 48000 || fmt.readUInt16LE(12) !== 2 || fmt.readUInt16LE(14) !== 16 || data.length % 2) throw Error('AUDIO_WAV_FORMAT_INVALID');
    return data.length / 48000;
  }
  if (format !== 'mp3') throw Error('AUDIO_FORMAT_INVALID');
  // MPEG Layer III frame walk supports CBR/VBR; no file-name or user duration is trusted.
  let i = 0, seconds = 0, frames = 0;
  if (bytes.toString('ascii', 0, 3) === 'ID3') {
    if (bytes.length < 10 || [...bytes.subarray(6, 10)].some(v => v > 127) || (bytes[5] & 16)) throw Error('AUDIO_MP3_TAG_INVALID');
    i = 10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]);
  }
  while (i + 4 <= bytes.length) {
    if (bytes.length - i === 128 && bytes.toString('ascii', i, i + 3) === 'TAG') { i = bytes.length; break; }
    const h = bytes.readUInt32BE(i), version = (h >>> 19) & 3, layer = (h >>> 17) & 3, rateId = (h >>> 10) & 3, bitrateId = (h >>> 12) & 15;
    if ((h >>> 21) !== 2047 || version === 1 || layer !== 1 || rateId === 3 || bitrateId === 0 || bitrateId === 15) throw Error('AUDIO_MP3_FRAME_INVALID');
    const bitrate = (version === 3 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320] : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[bitrateId] * 1000;
    const rate = [44100,48000,32000][rateId] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const length = Math.floor((version === 3 ? 144 : 72) * bitrate / rate) + ((h >>> 9) & 1);
    if (i + length > bytes.length) throw Error('AUDIO_MP3_TRUNCATED');
    seconds += (version === 3 ? 1152 : 576) / rate; frames++; i += length;
  }
  if (!frames || i !== bytes.length) throw Error('AUDIO_MP3_INVALID');
  return seconds;
}
function validateScripts(locale, scripts) {
  if (!scripts || scripts.locale !== locale || scripts.packVersion !== Catalog.VERSION || !Array.isArray(scripts.cues)) throw Error('AUDIO_SCRIPTS_INVALID');
  const seen = new Set();
  for (const cue of scripts.cues) {
    if (!Catalog.CUES[cue.eventId] || seen.has(cue.eventId) || cue.transcript !== I18N.lookup(Catalog.CUES[cue.eventId].key, locale)
      || cue.scriptHash !== hash(cue.transcript) || cue.visibility !== 'public' || !cue.style || !cue.trigger || !cue.pronunciation
      || !Array.isArray(cue.targetSeconds) || cue.targetSeconds.length !== 2 || cue.targetSeconds[1] > 20) throw Error('AUDIO_SCRIPT_INVALID');
    seen.add(cue.eventId);
  }
  if (seen.size !== Object.keys(Catalog.CUES).length) throw Error('AUDIO_SCRIPTS_INCOMPLETE');
}
function check(root = ROOT, release = false) {
  for (const locale of ['zh-CN', 'en-US']) validateScripts(locale, JSON.parse(fs.readFileSync(path.join(root, 'design/audio/scripts', locale + '.json'), 'utf8')));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'web/assets/audio/manifest.json'), 'utf8'));
  const assets = validateManifest(manifest), sizes = { 'zh-CN': 0, 'en-US': 0 };
  for (const a of assets.values()) {
    const bytes = fs.readFileSync(path.join(root, 'web', a.path.slice(1)));
    if (bytes.length !== a.bytes || hash(bytes) !== a.assetHash || Math.abs(duration(bytes, a.format) - a.duration) > .02
      || hash(I18N.lookup(Catalog.CUES[a.cueId].key, a.locale)) !== a.scriptHash) throw Error('AUDIO_ASSET_CHANGED');
    sizes[a.locale] += bytes.length;
  }
  if (Object.values(sizes).some(v => v > LIMIT)) throw Error('AUDIO_PACK_TOO_LARGE');
  if (release && assets.size !== Object.keys(Catalog.CUES).length * 2) throw Error('AUDIO_RELEASE_INCOMPLETE');
  return { clips: assets.size, expected: Object.keys(Catalog.CUES).length * 2, sizes, ready: assets.size === Object.keys(Catalog.CUES).length * 2 };
}
function importPack({ dir, locale, voiceId, model, generatedAt, root = ROOT }) {
  if (!path.isAbsolute(dir || '') || !['zh-CN', 'en-US'].includes(locale) || !voiceId?.trim() || !model?.trim() || !Number.isFinite(Date.parse(generatedAt))) throw Error('AUDIO_IMPORT_ARGUMENTS');
  const scriptFile = path.join(dir, 'scripts.json');
  if (!fs.existsSync(scriptFile) || fs.statSync(scriptFile).size > 512 * 1024) throw Error('AUDIO_IMPORT_SCRIPTS_REQUIRED');
  validateScripts(locale, JSON.parse(fs.readFileSync(scriptFile, 'utf8')));
  const folder = path.join(root, 'web/assets/audio'), manifestFile = path.join(folder, 'manifest.json');
  const previous = JSON.parse(fs.readFileSync(manifestFile, 'utf8')), old = validateManifest(previous), incoming = [];
  // Validate the entire incoming language before touching the destination.
  for (const cueId of Object.keys(Catalog.CUES)) {
    const matches = ['wav', 'mp3'].filter(ext => fs.existsSync(path.join(dir, `${cueId}.${ext}`)));
    if (matches.length !== 1) throw Error(`AUDIO_IMPORT_CLIP_MISSING_OR_DUPLICATE:${cueId}`);
    const format = matches[0], file = path.join(dir, `${cueId}.${format}`), stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('AUDIO_SIZE_INVALID');
    const bytes = fs.readFileSync(file), assetHash = hash(bytes);
    const asset = { cueId, locale, format, path: `/assets/audio/${locale}/${cueId}.${assetHash}.${format}`, assetHash,
      scriptHash: hash(I18N.lookup(Catalog.CUES[cueId].key, locale)), duration: duration(bytes, format), bytes: bytes.length,
      voiceId, model, generatedAt, version: Catalog.VERSION };
    incoming.push({ asset, bytes });
  }
  if (incoming.reduce((n, x) => n + x.bytes.length, 0) > LIMIT) throw Error('AUDIO_PACK_TOO_LARGE');
  const assets = [...old.values()].filter(a => a.locale !== locale).concat(incoming.map(x => x.asset));
  const manifest = { schemaVersion: 1, packVersion: Catalog.VERSION, status: assets.length === Object.keys(Catalog.CUES).length * 2 ? 'ready' : 'partial', assets };
  validateManifest(manifest);
  const written = []; let temporary;
  try {
    for (const { asset, bytes } of incoming) {
      const file = path.join(root, 'web', asset.path.slice(1)); fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file)) { if (hash(fs.readFileSync(file)) !== asset.assetHash) throw Error('AUDIO_DESTINATION_CORRUPT'); continue; }
      fs.writeFileSync(file, bytes, { flag: 'wx' }); written.push(file);
    }
    temporary = manifestFile + `.tmp-${crypto.randomUUID()}`; fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, manifestFile); temporary = null;
  } catch (error) {
    for (const file of written) fs.unlinkSync(file);
    if (temporary && fs.existsSync(temporary)) fs.unlinkSync(temporary);
    throw error;
  }
  return { locale, imported: incoming.length, ready: manifest.status === 'ready' };
}
if (require.main === module) {
  try {
    const argv = process.argv.slice(2), options = Object.fromEntries(argv.filter(v => v.startsWith('--') && v.includes('=')).map(v => { const i = v.indexOf('='); return [v.slice(2, i), v.slice(i + 1)]; }));
    const result = argv.includes('import') ? importPack({ dir: options.dir, locale: options.locale, voiceId: options.voice, model: options.model, generatedAt: options['generated-at'] }) : check(ROOT, argv.includes('--release'));
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.ready) process.stdout.write('Audio preparation is valid; the full bilingual voice pack is NOT delivered yet.\n');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
module.exports = { duration, hash, validateScripts, check, importPack };
