const fs = require('fs');
const path = require('path');
const { toFont7 } = require('../lib/fonts.js');
const store = require('../lib/lightweight_store');
const { uploadVv, fetchVvAny, deleteVv } = require('../lib/githubVv');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');

// View-once wrappers WhatsApp has used, oldest to newest. The 2026-11
// WhatsApp update added viewOnceMessageV3 and the LID variant
// viewOnceMessageV2Lid (Baileys rc14's proto does not even define V3 /
// V2Lid, so they can only arrive through a path that preserves them —
// check them anyway, it costs nothing). ptvMessage is Baileys' own
// view-once VIDEO container (rc14 sends view-once video as
// ptvMessage; its proto type IS VideoMessage).
const VIEW_ONCE_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'viewOnceMessageV2Lid', 'viewOnceMessageV3'];

// Unwrap the layers WhatsApp puts around a quoted message:
// ephemeralMessage (disappearing chats) and viewOnceMessageV2 /
// viewOnceMessage (modern view-once media). The bot's own antidelete
// handler (commands/antidelete.js) already unwraps viewOnceMessageV2
// the same way.
function unwrapQuoted(quoted) {
  let msg = quoted;
  let wasViewOnce = false;
  for (let i = 0; i < 4 && msg; i++) {
    if (msg.ephemeralMessage?.message) { msg = msg.ephemeralMessage.message; continue; }
    // ptvMessage IS the media (a VideoMessage) — wrap it so the
    // extractors below see a plain videoMessage.
    if (msg.ptvMessage) { msg = { videoMessage: msg.ptvMessage }; wasViewOnce = true; continue; }
    let unwrapped = false;
    for (const w of VIEW_ONCE_WRAPPERS) {
      if (msg[w]?.message) { msg = msg[w].message; wasViewOnce = true; unwrapped = true; break; }
    }
    if (unwrapped) continue;
    break;
  }
  return { msg, wasViewOnce };
}

// Find the reply context (quoted message + its stanzaId) no matter which
// message type carries the reply (text, sticker, image/video caption,
// audio, document...). The top-level message itself can also sit inside
// an ephemeralMessage wrapper.
function quotedCtx(message) {
  let content = (message && message.message) || {};
  for (let i = 0; i < 3 && content; i++) {
    if (content.ephemeralMessage && content.ephemeralMessage.message) { content = content.ephemeralMessage.message; continue; }
    break;
  }
  for (const key of Object.keys(content)) {
    const ctx = content[key] && content[key].contextInfo;
    if (ctx && ctx.quotedMessage) return { quotedMessage: ctx.quotedMessage, stanzaId: ctx.stanzaId || null, participant: ctx.participant || null };
  }
  return null;
}

// Extract view-once media (image / video / audio) from a quoted message.
// Returns { kind, msg, caption, mimetype, ptt } or null.
function extractViewOnceMedia(quotedMessage) {
  const { msg: quoted, wasViewOnce } = unwrapQuoted(quotedMessage);
  if (!quoted) return null;
  // The quoted message itself can carry a top-level viewOnce flag (the
  // MISHU-MINI plugin checks quotedMsg.viewOnce) — honour it too.
  const isVO = wasViewOnce || quoted.viewOnce === true;
  if (quoted.imageMessage && (isVO || quoted.imageMessage.viewOnce)) {
    return { kind: 'image', msg: quoted.imageMessage, caption: quoted.imageMessage.caption || '' };
  }
  if (quoted.videoMessage && (isVO || quoted.videoMessage.viewOnce)) {
    return { kind: 'video', msg: quoted.videoMessage, caption: quoted.videoMessage.caption || '' };
  }
  if (quoted.audioMessage && (isVO || quoted.audioMessage.viewOnce)) {
    return { kind: 'audio', msg: quoted.audioMessage, mimetype: quoted.audioMessage.mimetype || 'audio/ogg; codecs=opus', ptt: Boolean(quoted.audioMessage.ptt) };
  }
  if (quoted.ptvMessage) {
    return { kind: 'video', msg: quoted.ptvMessage, caption: quoted.ptvMessage.caption || '' };
  }
  return null;
}

// One-line shape of a message tree, e.g. "ephemeralMessage>viewOnceMessageV2>imageMessage".
// Recorded in the diagnostics so a sighting that extracts nothing still tells
// us exactly what WhatsApp sent. Buffers and long strings are not descended into.
function describeShape(node, depth) {
  if (!node || typeof node !== 'object' || Buffer.isBuffer(node) || depth > 4) return '';
  const keys = Object.keys(node);
  if (!keys.length) return '';
  const parts = [];
  for (const k of keys) {
    const v = node[k];
    if (v && typeof v === 'object' && !Buffer.isBuffer(v) && !Array.isArray(v)) {
      const sub = describeShape(v, depth + 1);
      parts.push(sub ? k + '>' + sub : k);
    } else {
      parts.push(k);
    }
  }
  return parts.join(',');
}

// Deep search for view-once media anywhere in a message tree. Fallback for
// wrapper shapes the structured unwrap does not know (WhatsApp changes
// nesting between clients). Only counts when a view-once wrapper key was
// seen on the path, or the media node itself carries viewOnce:true.
// NEVER descends into contextInfo/quotedMessage: a reply quoting a
// view-once carries the stripped quoted copy there, and downloading from
// it always throws "No valid media URL or directPath" (seen live).
function deepFindMedia(node, depth, sawWrapper) {
  if (!node || typeof node !== 'object' || Buffer.isBuffer(node) || depth > 5) return null;
  const flagged = sawWrapper || node.viewOnce === true;
  if (node.imageMessage && (flagged || node.imageMessage.viewOnce)) {
    return { kind: 'image', msg: node.imageMessage, caption: node.imageMessage.caption || '' };
  }
  if (node.videoMessage && (flagged || node.videoMessage.viewOnce)) {
    return { kind: 'video', msg: node.videoMessage, caption: node.videoMessage.caption || '' };
  }
  if (node.audioMessage && (flagged || node.audioMessage.viewOnce)) {
    return { kind: 'audio', msg: node.audioMessage, mimetype: node.audioMessage.mimetype || 'audio/ogg; codecs=opus', ptt: Boolean(node.audioMessage.ptt) };
  }
  // ptvMessage is Baileys' view-once video container — it IS view-once
  // by definition, no wrapper flag needed.
  if (node.ptvMessage) {
    return { kind: 'video', msg: node.ptvMessage, caption: node.ptvMessage.caption || '' };
  }
  for (const k of Object.keys(node)) {
    if (k === 'contextInfo' || k === 'quotedMessage') continue;
    const v = node[k];
    if (v && typeof v === 'object' && !Buffer.isBuffer(v) && !Array.isArray(v)) {
      const found = deepFindMedia(v, depth + 1, flagged || k === 'viewOnceMessageV2' || k === 'viewOnceMessage' || k === 'viewOnceMessageV2Extension' || k === 'viewOnceMessageV2Lid' || k === 'viewOnceMessageV3' || k === 'ptvMessage' || k === 'ephemeralMessage');
      if (found) return found;
    }
  }
  return null;
}

// Structured extract first; when allowDeep is set, fall back to the deep
// search. The quoted-copy path keeps allowDeep off: replying to a normal
// photo must NOT unlock it.
function extractViewOnceMediaDeep(quotedMessage, allowDeep) {
  const found = extractViewOnceMedia(quotedMessage);
  if (found || !allowDeep) return found;
  return deepFindMedia(quotedMessage, 0, false);
}

// ---- On-arrival capture -----------------------------------------------
// A view-once pic/video/voice is deleted from WhatsApp's servers once
// it is viewed, so downloading it only when someone replies is too late
// — the human usually opened it first. Capture it the moment it arrives
// (same idea as antidelete's storeMessage) and keep it for a reply.
// Cache lives in commands/tmp/vv/ (ephemeral disk, like antidelete's
// tmp files) and is pruned after 2 hours.
const VV_CACHE_DIR = path.join(__dirname, '../tmp/vv');
const VV_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

// Live diagnostics for .vv, readable via GET /diag -> vv. This is how we
// tell, without Heroku logs, whether the capture ran and where a reply's
// download failed.
const vvDiag = {
  codeVersion: 'destroyer-20261122-vv5', // vv5: V3/V2Lid/ptvMessage wrappers + web-placeholder detection (2026-11 WhatsApp update)
  upserts: 0,         // messages.upsert batches seen (any type)
  lastUpsert: null,   // { type, keys, at } of the last batch seen
  sightings: 0,       // incoming messages carrying a view-once wrapper
  lastSighting: null, // { id, at, structure, extractFound }
  placeholderSightings: 0, // view-once wrappers whose media never arrived (web-class placeholder — nothing to download)
  lastPlaceholder: null, // { id, kind, at, structure } of the last placeholder
  webClass: process.env.WA_BROWSER !== 'android', // true while the socket announces as a web browser (WhatsApp withholds view-once media from web companions)
  mediaSeen: 0,       // incoming messages carrying any image/video/audio (view-once or not)
  lastMediaShape: null, // { id, at, structure } of the last media message that was NOT recognised as view-once
  captured: 0,        // view-once messages successfully cached on arrival
  captureErrors: 0,   // capture attempts that threw
  lastCapture: null,  // { id, kind, ok, error, at, structure }
  cacheHits: 0,       // replies served from the on-arrival cache
  cacheMisses: 0,     // replies with no cache file for the stanzaId
  recentHits: 0,      // replies served by the newest-cache-in-chat fallback
  remoteHits: 0,      // replies served from the GitHub-persisted cache
  remoteUploads: 0,   // captures also saved to the GitHub cache
  remoteUploadErrors: 0, // GitHub cache uploads that failed/skipped
  storeHits: 0,       // replies served from the store's original
  quotedFallbacks: 0, // replies that fell back to the quoted copy
  reuploadAttempts: 0, // sender re-upload attempts (mediaKey-only copies)
  reuploadHits: 0,    // re-uploads that returned usable media
  lastReply: null,    // { stanzaId, source, ok, at, storeFound, quotedFound }
  lastError: null,    // last download error message
};

function getVvDiag() {
  let cacheFiles = 0;
  let cacheFileNames = [];
  try {
    if (fs.existsSync(VV_CACHE_DIR)) {
      cacheFileNames = fs.readdirSync(VV_CACHE_DIR).filter((n) => n.startsWith('vv-'));
      cacheFiles = cacheFileNames.length;
    }
  } catch (_) {}
  return { ...vvDiag, cacheFiles, cacheFileNames };
}

// Called for every messages.upsert (any type) so /diag shows whether
// messages are reaching the socket at all — if a view-once is sent and
// neither upserts nor sightings move, it never arrived at the socket.
function recordUpsert(type, keys) {
  vvDiag.upserts++;
  vvDiag.lastUpsert = { type: type || null, keys: Array.isArray(keys) ? keys.slice(0, 3) : [], at: new Date().toISOString() };
}

function vvSafeId(id) {
  return String(id || '').replace(/[^A-Za-z0-9_-]/g, '_');
}

function vvExt(kind) {
  return kind === 'video' ? '.mp4' : kind === 'audio' ? '.ogg' : '.jpg';
}

function pruneVvCache() {
  try {
    if (!fs.existsSync(VV_CACHE_DIR)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(VV_CACHE_DIR)) {
      if (!name.startsWith('vv-')) continue;
      const p = path.join(VV_CACHE_DIR, name);
      try {
        if (now - fs.statSync(p).mtimeMs > VV_CACHE_TTL_MS) fs.unlinkSync(p);
      } catch (_) {}
    }
  } catch (_) {}
}

// True when a media node carries something downloadable: a mediaKey,
// a directPath, or a url. View-once PLACEHOLDERS (the 2026-11 WhatsApp
// update for web-class companions) carry none of these — the media was
// never delivered to the bot, so downloading would only throw "No
// valid media URL or directPath".
function hasUsableMedia(media) {
  if (!media || typeof media !== 'object') return false;
  const k = media.mediaKey;
  if (k && ((typeof k === 'string' && k.length > 0) || (typeof k.length === 'number' && k.length > 0) || (typeof k === 'object' && Object.keys(k).length > 0))) return true;
  if (typeof media.directPath === 'string' && media.directPath.length > 0) return true;
  if (typeof media.url === 'string' && media.url.length > 0) return true;
  return false;
}

// Record a view-once placeholder in /diag and leave a marker file so
// an explicit .vv gets an honest answer ("media was never delivered")
// instead of "send a fresh view-once" (a fresh one sent the same way
// would placeholder too). Markers prune with the cache (2h TTL).
function recordPlaceholder(id, chatId, kind, structure) {
  vvDiag.placeholderSightings++;
  vvDiag.lastPlaceholder = { id, kind: kind || null, at: new Date().toISOString(), structure: structure || null };
  try {
    fs.mkdirSync(VV_CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(VV_CACHE_DIR, 'vv-' + vvSafeId(id) + '.placeholder'), JSON.stringify({ kind: kind || null, chatId: chatId || null, at: Date.now() }));
  } catch (_) {}
}

// True when a media node holds ONLY a mediaKey (no url, no
// directPath). downloadContentFromMessage throws for exactly this shape
// ("No valid media URL or directPath") — the node is downloadable only
// after the sender's device re-uploads it. NOTE: hasUsableMedia() counts
// a bare mediaKey as usable, so it CANNOT gate a re-upload attempt —
// a mediaKey-only node would pass hasUsableMedia and never be retried.
function hasMediaKeyOnly(media) {
  if (!media || typeof media !== 'object') return false;
  const k = media.mediaKey;
  const hasKey = k && ((typeof k === 'string' && k.length > 0) || (typeof k.length === 'number' && k.length > 0) || (typeof k === 'object' && Object.keys(k).length > 0));
  if (!hasKey) return false;
  if (typeof media.directPath === 'string' && media.directPath.length > 0) return false;
  if (typeof media.url === 'string' && media.url.length > 0) return false;
  return true;
}

// Cap on a sender re-upload: a dead/offline sender must not hang .vv
// forever. Overridable for tests via __setReuploadTimeoutMs.
let REUPLOAD_TIMEOUT_MS = 25000;

// Ask the sender's device to re-upload media we hold only by mediaKey.
// wamessage must be a FULL WAMessage ({ key, message }):
// sock.updateMediaMessage unwraps the view-once/ephemeral wrappers
// itself (assertMediaContent) and MUTATES the media node's directPath +
// url on success, so reextract() (run on the same message tree) finds
// the now-downloadable node. Returns the re-extracted media
// ({ kind, msg, ... }) with usable media, or null when no attempt was
// made or it failed (timeout, throw, sender cannot re-upload, or the
// re-extracted node still has no url/directPath). NEVER for a
// placeholder target: its media was never delivered, so there is
// nothing for the sender to re-upload.
async function tryReupload(sock, found, wamessage, reextract, stanzaId) {
  if (!found || !found.msg || !hasMediaKeyOnly(found.msg)) return null;
  if (!sock || typeof sock.updateMediaMessage !== 'function') return null;
  if (stanzaId && isPlaceholder(stanzaId)) return null;
  vvDiag.reuploadAttempts++;
  const TIMEOUT = Symbol('reupload-timeout');
  let result;
  try {
    result = await Promise.race([
      sock.updateMediaMessage(wamessage),
      new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), REUPLOAD_TIMEOUT_MS)),
    ]);
  } catch (_) {
    return null;
  }
  if (result === TIMEOUT) return null;
  const after = reextract();
  if (after && after.msg && (after.msg.url || after.msg.directPath)) {
    vvDiag.reuploadHits++;
    return after;
  }
  return null;
}

// Was this stanzaId seen as a placeholder (wrapper present, no media)?
function isPlaceholder(stanzaId) {
  try {
    const p = path.join(VV_CACHE_DIR, 'vv-' + vvSafeId(stanzaId) + '.placeholder');
    if (!fs.existsSync(p)) return false;
    const meta = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Boolean(meta && meta.at && Date.now() - meta.at <= VV_CACHE_TTL_MS);
  } catch (_) { return false; }
}

// Download a view-once message the moment it arrives and cache it.
// Call for EVERY incoming message; no-ops when it is not view-once.
async function cacheViewOnce(message, sock) {
  try {
    const id = message && message.key && message.key.id;
    if (!id || !message.message) return;
    const content = message.message;
    const hasWrapper = Boolean(
      content.viewOnceMessageV2 || content.viewOnceMessage || content.viewOnceMessageV2Extension || content.viewOnceMessageV2Lid || content.viewOnceMessageV3 || content.ptvMessage ||
      (content.ephemeralMessage && content.ephemeralMessage.message &&
        (content.ephemeralMessage.message.viewOnceMessageV2 || content.ephemeralMessage.message.viewOnceMessage || content.ephemeralMessage.message.viewOnceMessageV2Extension || content.ephemeralMessage.message.viewOnceMessageV2Lid || content.ephemeralMessage.message.viewOnceMessageV3 || content.ephemeralMessage.message.ptvMessage)) ||
      content.imageMessage?.viewOnce || content.videoMessage?.viewOnce || content.audioMessage?.viewOnce
    );
    const found = extractViewOnceMediaDeep(message.message, true);
    // A sighting is a view-once recognised on arrival — by its wrapper
    // OR by the deep search finding view-once media in any nesting.
    // (vv3 counted wrappers only, so oddly-nested view-once arrivals
    // were invisible in /diag even when they were captured.)
    if (hasWrapper || found) {
      vvDiag.sightings++;
      vvDiag.lastSighting = { id, at: new Date().toISOString(), structure: describeShape(content, 0), extractFound: Boolean(found) };
    }
    if (!found) {
      // Wrapper present but no media node at all: an empty placeholder
      // stub (web-class companion gets no media content). Record it —
      // otherwise the next .vv failure is blind again.
      if (hasWrapper) recordPlaceholder(id, message.key.remoteJid, null, describeShape(content, 0));
      // Diagnostic only: record the shape of plain media messages so a
      // future "not saved" failure shows whether WhatsApp delivered the
      // view-once stripped of its wrapper (plain imageMessage) or not.
      // No download, no behaviour change — /diag just stops being blind.
      const inner = content.ephemeralMessage && content.ephemeralMessage.message ? content.ephemeralMessage.message : content;
      if (inner.imageMessage || inner.videoMessage || inner.audioMessage) {
        vvDiag.mediaSeen++;
        vvDiag.lastMediaShape = { id, at: new Date().toISOString(), structure: describeShape(content, 0) };
      }
      return;
    }
    // Media node present but with no key, path or url: a placeholder
    // stub. Do NOT attempt the download (it can only throw) — record
    // it and stop here.
    if (!hasUsableMedia(found.msg)) {
      recordPlaceholder(id, message.key.remoteJid, found.kind, describeShape(content, 0));
      pruneVvCache();
      return;
    }
    const buffer = await downloadMedia(found.msg, found.kind, sock);
    fs.mkdirSync(VV_CACHE_DIR, { recursive: true });
    const base = path.join(VV_CACHE_DIR, 'vv-' + vvSafeId(id));
    fs.writeFileSync(base + vvExt(found.kind), buffer);
    fs.writeFileSync(base + '.json', JSON.stringify({ kind: found.kind, caption: found.caption || '', mimetype: found.mimetype || null, ptt: Boolean(found.ptt), chatId: message.key.remoteJid || null, at: Date.now() }));
    vvDiag.captured++;
    vvDiag.lastCapture = { id, kind: found.kind, ok: true, at: new Date().toISOString(), structure: describeShape(content, 0) };
    // ALSO save it to the GitHub cache, so a restart/deploy between the
    // view-once and the reply can no longer wipe it (the local cache and
    // the in-memory store both die on restart — that is exactly how the
    // last three live tests failed). Fire-and-forget: the local file
    // above is already written, so the reply works even if this is slow.
    uploadVv(message.key.remoteJid, id, { kind: found.kind, buffer, caption: found.caption || '', mimetype: found.mimetype || null, ptt: Boolean(found.ptt) })
      .then((ok) => { if (ok) vvDiag.remoteUploads++; else vvDiag.remoteUploadErrors++; })
      .catch(() => { vvDiag.remoteUploadErrors++; });
    pruneVvCache();
  } catch (e) {
    const msg = (e && e.message) || String(e);
    vvDiag.captureErrors++;
    vvDiag.lastCapture = { id: (message && message.key && message.key.id) || null, kind: null, ok: false, error: msg, at: new Date().toISOString(), structure: describeShape((message && message.message) || {}, 0) };
    console.error('[vv-cache] capture failed:', msg);
  }
}

// Read a cached view-once by the original message id (stanzaId).
// Returns { kind, buffer, caption, mimetype, ptt } or null.
function loadCached(stanzaId) {
  try {
    const base = path.join(VV_CACHE_DIR, 'vv-' + vvSafeId(stanzaId));
    const metaPath = base + '.json';
    if (!fs.existsSync(metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const file = base + vvExt(meta.kind);
    if (!fs.existsSync(file)) return null;
    return { kind: meta.kind, buffer: fs.readFileSync(file), caption: meta.caption || '', mimetype: meta.mimetype || null, ptt: Boolean(meta.ptt) };
  } catch (_) {
    return null;
  }
}

// Fallback when the reply's stanzaId matches no cache file (seen live:
// the sighted id and the reply's stanzaId can differ). Take the newest
// cached view-once from the SAME chat, at most 10 minutes old — in a DM
// that is the message being replied to. Only used after the exact lookup
// already missed, so it can only turn a certain failure into a hit.
function loadRecentCached(chatId, maxAgeMs) {
  try {
    if (!fs.existsSync(VV_CACHE_DIR)) return null;
    let best = null;
    for (const name of fs.readdirSync(VV_CACHE_DIR)) {
      if (!name.startsWith('vv-') || !name.endsWith('.json')) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(VV_CACHE_DIR, name), 'utf8'));
        if (meta.chatId !== chatId) continue;
        if (!meta.at || Date.now() - meta.at > maxAgeMs) continue;
        if (!best || meta.at > best.meta.at) best = { name, meta };
      } catch (_) {}
    }
    if (!best) return null;
    const file = path.join(VV_CACHE_DIR, best.name.slice(0, -5) + vvExt(best.meta.kind));
    if (!fs.existsSync(file)) return null;
    return { kind: best.meta.kind, buffer: fs.readFileSync(file), caption: best.meta.caption || '', mimetype: best.meta.mimetype || null, ptt: Boolean(best.meta.ptt) };
  } catch (_) {
    return null;
  }
}

// Resolve the media source. The QUOTED copy of a view-once message often
// carries no working media key (WhatsApp strips it from quoted copies),
// so downloading from it throws "Could not download". Load the ORIGINAL
// message from the store by its stanzaId instead — that is the same full
// message the bot received, with the real media key (the pattern
// antidelete's storeMessage and myfunc's getQuotedMessage use).
// Falls back to the quoted copy when the store has no such message.
async function resolveSource(sock, chatId, ctx, message) {
  // 1) On-arrival cache — the copy saved when the message arrived, before
  //    anyone could view (and consume) it. This is the reliable source.
  if (ctx?.stanzaId) {
    const cached = loadCached(ctx.stanzaId);
    if (cached) {
      vvDiag.cacheHits++;
      vvDiag.lastReply = { stanzaId: ctx.stanzaId, source: 'cache', ok: true, at: new Date().toISOString(), storeFound: null, quotedFound: null };
      return cached;
    }
    vvDiag.cacheMisses++;
    // 1b) Newest cache in this chat (stanzaId mismatch fallback) — ONLY
    // when the reply is actually TO a view-once. Without this check, ANY
    // reply to ANY message within 10 min of a view-once arrival unlocked
    // that view-once again ("Sent to your inbox" spam on normal replies:
    // the quoted stanzaId exists for every reply, so the exact lookup
    // missed and the fallback grabbed an unrelated recent view-once).
    // extractViewOnceMedia detects the view-once wrapper in the quoted
    // copy (the wrapper survives; only the media key is stripped).
    // NEVER for a placeholder target: the marker says THIS stanzaId's
    // media was never delivered, so the fallback would hand back an
    // UNRELATED view-once from the same chat as if it were this one
    // (caught by test_viewonce_v5: a .vv to a stub returned the last
    // real view-once in the chat).
    if (extractViewOnceMedia(ctx.quotedMessage) && !isPlaceholder(ctx.stanzaId)) {
      const recent = loadRecentCached(chatId, 10 * 60 * 1000);
      if (recent) {
        vvDiag.recentHits++;
        vvDiag.lastReply = { stanzaId: ctx.stanzaId, source: 'cache-recent', ok: true, at: new Date().toISOString(), storeFound: null, quotedFound: null };
        return recent;
      }
    }
  }
  // 1c) GitHub-persisted cache — survives restarts/deploys, when the
  // local cache and the in-memory store are both wiped. Re-seed the
  // local cache so the next reply is instant.
  if (ctx?.stanzaId) {
    try {
      // Try the reply's chatId AND its alternate forms (LID vs phone
      // number) — the capture is stored under the arrival form, and
      // the reply may use the other one.
      const chatCandidates = [chatId];
      const gkey = (message && message.key) || {};
      for (const alt of [gkey.remoteJidAlt, gkey.participantAlt]) {
        if (alt && !chatCandidates.includes(alt)) chatCandidates.push(alt);
      }
      const remote = await fetchVvAny(chatCandidates, ctx.stanzaId);
      if (remote) {
        vvDiag.remoteHits++;
        vvDiag.lastReply = { stanzaId: ctx.stanzaId, source: 'github', ok: true, at: new Date().toISOString(), storeFound: null, quotedFound: null };
        try {
          fs.mkdirSync(VV_CACHE_DIR, { recursive: true });
          const base = path.join(VV_CACHE_DIR, 'vv-' + vvSafeId(ctx.stanzaId));
          fs.writeFileSync(base + vvExt(remote.kind), remote.buffer);
          fs.writeFileSync(base + '.json', JSON.stringify({ kind: remote.kind, caption: remote.caption || '', mimetype: remote.mimetype || null, ptt: Boolean(remote.ptt), chatId: chatId || null, at: Date.now() }));
        } catch (_) {}
        return remote;
      }
    } catch (_) { /* fall through to the store */ }
  }
  // Placeholder target, and the GitHub rescue above missed: this
  // stanzaId's media was never delivered to this bot, so NOTHING below
  // may serve media for it — the store holds the same stub (download
  // would only throw) and the quoted copy is the same stub. Return
  // null so the caller answers honestly instead of unlocking nothing
  // (or, worse, an unrelated message).
  if (ctx?.stanzaId && isPlaceholder(ctx.stanzaId)) {
    vvDiag.lastReply = { stanzaId: ctx.stanzaId, source: 'placeholder', ok: false, at: new Date().toISOString(), storeFound: null, quotedFound: null };
    return null;
  }
  // 2) Original message from the store — by stanzaId alone, BEFORE the
  // quoted-copy check. The quoted copy often loses its view-once
  // markers (and its media key) in transit, so gating the store behind
  // "quoted looks like a view-once" threw away the one copy that still
  // has the full media key. The store holds the ORIGINAL as it arrived,
  // and the lookup is by exact stanzaId, so it can only ever unlock
  // the exact message replied to (no spam risk — unlike the
  // cache-recent fallback, this never grabs an unrelated message).
  let storeFound = null;
  if (ctx?.stanzaId) {
    try {
      // The chat can arrive under a LID or a phone-number JID, and the
      // store keys by the raw remoteJid — so try the reply's alternate
      // form too (remoteJidAlt / participantAlt hold it when the chat
      // arrived as a LID). A plain lookup misses across the two forms.
      const chatCandidates = [chatId];
      const key = (message && message.key) || {};
      for (const alt of [key.remoteJidAlt, key.participantAlt]) {
        if (alt && !chatCandidates.includes(alt)) chatCandidates.push(alt);
      }
      let original = null;
      for (const cid of chatCandidates) {
        original = await store.loadMessage(cid, ctx.stanzaId);
        if (original && original.message) break;
      }
      storeFound = Boolean(original && original.message);
      if (original && original.message) {
        const origFound = extractViewOnceMediaDeep(original.message, true);
        if (origFound) {
          // The store copy can itself hold only a mediaKey (no
          // url/directPath) when the original arrived stripped —
          // downloading from it throws. Ask the sender to re-upload
          // the ORIGINAL message before falling through to the
          // quoted copy (which is stripped the same way or worse).
          const reuploaded = await tryReupload(sock, origFound, original, () => extractViewOnceMediaDeep(original.message, true), ctx.stanzaId);
          if (reuploaded) {
            vvDiag.storeHits++;
            vvDiag.lastReply = { stanzaId: ctx.stanzaId, source: 'reupload', ok: true, at: new Date().toISOString(), storeFound, quotedFound: null };
            return reuploaded;
          }
          vvDiag.storeHits++;
          vvDiag.lastReply = { stanzaId: ctx.stanzaId, source: 'store', ok: true, at: new Date().toISOString(), storeFound, quotedFound: null };
          return origFound;
        }
      }
    } catch (_) { /* fall through to the quoted copy */ }
  }
  // 3) Quoted copy, last resort — only when it actually looks like a
  // view-once. When it does not, record what it looked like in /diag
  // so the next failure is diagnosable instead of blind.
  const found = extractViewOnceMedia(ctx?.quotedMessage);
  if (!found) {
    vvDiag.lastReply = { stanzaId: ctx?.stanzaId || null, source: 'none', ok: false, at: new Date().toISOString(), storeFound, quotedFound: false, quotedShape: describeShape(ctx?.quotedMessage, 0) };
    return null;
  }
  // The quoted copy is usually stripped (wrapper + mediaKey, no
  // url/directPath) when the original never reached the socket — the
  // store above already missed, so this is the last copy that exists.
  // Ask the sender to re-upload it before giving up. On failure the
  // existing behaviour stands: return found so buildMedia throws the
  // same honest error as today.
  if (ctx?.stanzaId && hasMediaKeyOnly(found.msg)) {
    const reupMsg = { key: { remoteJid: chatId, id: ctx.stanzaId, fromMe: false, ...(ctx.participant ? { participant: ctx.participant } : {}) }, message: ctx.quotedMessage };
    const reuploaded = await tryReupload(sock, found, reupMsg, () => extractViewOnceMedia(ctx.quotedMessage), ctx.stanzaId);
    if (reuploaded) {
      vvDiag.quotedFallbacks++;
      vvDiag.lastReply = { stanzaId: ctx?.stanzaId || null, source: 'reupload', ok: true, at: new Date().toISOString(), storeFound, quotedFound: true };
      return reuploaded;
    }
  }
  vvDiag.quotedFallbacks++;
  vvDiag.lastReply = { stanzaId: ctx?.stanzaId || null, source: 'quoted', ok: true, at: new Date().toISOString(), storeFound, quotedFound: true };
  return found;
}

async function buildMedia(found, sock) {
  if (found.buffer) return { kind: found.kind, buffer: found.buffer, caption: found.caption || '', mimetype: found.mimetype, ptt: found.ptt };
  return { kind: found.kind, buffer: await downloadMedia(found.msg, found.kind, sock), caption: found.caption || '', mimetype: found.mimetype, ptt: found.ptt };
}

// Best JID for DMing the sender: prefer the real phone-number JID
// (participantAlt/remoteJidAlt hold it when the sender arrives as a LID),
// strip any ':device' suffix.
function dmJid(message) {
  const key = (message && message.key) || {};
  const cands = [key.participantAlt, key.remoteJidAlt, key.participant, key.remoteJid].filter(Boolean);
  const pn = cands.find((j) => String(j).endsWith('@s.whatsapp.net'));
  if (pn) return String(pn).split('@')[0].split(':')[0] + '@s.whatsapp.net';
  if (!cands[0]) return null;
  const parts = String(cands[0]).split('@');
  return parts[0].split(':')[0] + '@' + (parts[1] || 's.whatsapp.net');
}

async function downloadMedia(msg, kind, sock) {
  try {
    // reuploadRequest lets Baileys ask the SENDER's device to re-upload
    // the media when the copy we hold has no working media key — the
    // quoted copy of a view-once is stripped exactly this way, so
    // without it the download throws "No valid media URL or directPath"
    // every time. Same proven pattern as .simage (reuploadRequest:
    // sock.updateMediaMessage). When the sender cannot re-upload (e.g.
    // media already gone), it fails the same way as before — no worse.
    const opts = { logger: pino({ level: 'silent' }) };
    if (sock && typeof sock.updateMediaMessage === 'function') opts.reuploadRequest = sock.updateMediaMessage;
    const stream = await downloadContentFromMessage(msg, kind, opts);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
    return buffer;
  } catch (e) {
    // MISHU-MINI plugin's fallback: a .download() helper on the quoted
    // object, when the framework attached one. Harmless when absent.
    if (msg && typeof msg.download === 'function') {
      const buf = await msg.download();
      if (buf && buf.length) return Buffer.from(buf);
    }
    throw e;
  }
}

async function deliver(sock, targetJid, media) {
  // Brand footer, written below the media in the inbox.
  const footer = 'POWERED BY SYED-MEER 🔥';
  if (media.kind === 'image') {
    const caption = (media.caption ? media.caption + '\n\n' : '') + footer;
    return sock.sendMessage(targetJid, { image: media.buffer, caption });
  }
  if (media.kind === 'video') {
    const caption = (media.caption ? media.caption + '\n\n' : '') + footer;
    return sock.sendMessage(targetJid, { video: media.buffer, caption });
  }
  // Voice notes carry no caption — the footer goes as a text below it.
  await sock.sendMessage(targetJid, { audio: media.buffer, mimetype: media.mimetype, ptt: media.ptt });
  return sock.sendMessage(targetJid, { text: footer });
}

// Send unlocked media to the replier's OWN inbox (a DM from the bot).
// In a DM the inbox is this chat. Returns true if it went to an inbox.
async function sendToInbox(sock, chatId, message, media) {
  const target = dmJid(message);
  if (!target || target === chatId) {
    await deliver(sock, chatId, media);
    return false;
  }
  try {
    await deliver(sock, target, media);
    return true;
  } catch (_) {
    // Could not DM (never chatted with the bot, privacy) — send here.
    await deliver(sock, chatId, media);
    return false;
  }
}

// Failure reply for an unlock that could not download. When the
// view-once arrived as a placeholder (WhatsApp sent only a stub to
// the bot), say so plainly — a fresh view-once sent the same way
// would stub too, so the generic "send a fresh one" text would lie.
async function sendUnlockFailed(sock, chatId, message, stanzaId) {
  const text = (stanzaId && isPlaceholder(stanzaId))
    ? '❌ ' + toFont7('Could not unlock this view-once. WhatsApp sent only a placeholder to the bot, so the media was never delivered.')
    : '❌ ' + toFont7('Could not unlock this view-once. It was not saved when it arrived - please send a fresh view-once and try again.');
  await sock.sendMessage(chatId, { text }, { quoted: message });
}

// .vv — reply to a view-once pic, video or voice note and the unlocked
// media goes to YOUR OWN inbox (a DM from the bot), not the group chat.
// Works for image, video and voice notes.
async function viewonceCommand(sock, chatId, message) {
    const ctx = quotedCtx(message);
    const found = await resolveSource(sock, chatId, ctx, message);
    if (!found) {
      // Honest answer for the 2026-11 placeholder: WhatsApp sent only a
      // stub to the bot (web-class companion), so the media was never
      // delivered — a fresh view-once sent the same way would stub too,
      // so do not pretend "send a fresh one" would fix it.
      if (ctx && ctx.stanzaId && isPlaceholder(ctx.stanzaId)) {
        await sock.sendMessage(chatId, { text: '❌ ' + toFont7('Could not unlock this view-once. WhatsApp sent only a placeholder to the bot, so the media was never delivered.') }, { quoted: message });
        return;
      }
      await sock.sendMessage(chatId, { text: '❌ ' + toFont7('Please reply to a view-once image, video or voice note.') }, { quoted: message });
      return;
    }
    let media;
    try {
      media = await buildMedia(found, sock);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      vvDiag.lastError = msg;
      if (vvDiag.lastReply) vvDiag.lastReply.ok = false;
      console.error('[vv] download failed:', msg);
      await sendUnlockFailed(sock, chatId, message, ctx && ctx.stanzaId);
      return;
    }
    await sendToInbox(sock, chatId, message, media);
    // Delivered — remove the GitHub copy so it does not linger (the
    // local cache still prunes itself after 2h).
    if (ctx && ctx.stanzaId) deleteVv(media.sourceChatId || chatId, ctx.stanzaId).catch(() => {});
}

// ANY reply to a view-once pic/video/voice (a text reply, a sticker,
// anything — .vv not needed) unlocks it into the replier's own inbox.
// Returns true when it handled the message.
async function handleViewOnceReply(sock, chatId, message) {
  const ctx = quotedCtx(message);
  const found = await resolveSource(sock, chatId, ctx, message);
  if (!found) return false;
  let media;
  try {
    media = await buildMedia(found, sock);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    vvDiag.lastError = msg;
    if (vvDiag.lastReply) vvDiag.lastReply.ok = false;
    console.error('[vv-auto] download failed:', msg);
    await sendUnlockFailed(sock, chatId, message, ctx && ctx.stanzaId);
    return true;
  }
  await sendToInbox(sock, chatId, message, media);
  if (ctx && ctx.stanzaId) deleteVv(media.sourceChatId || chatId, ctx.stanzaId).catch(() => {});
  return true;
}

module.exports = viewonceCommand;
module.exports.handleViewOnceReply = handleViewOnceReply;
module.exports.cacheViewOnce = cacheViewOnce;
module.exports.getVvDiag = getVvDiag;
module.exports.recordUpsert = recordUpsert;
module.exports.isPlaceholder = isPlaceholder;
module.exports.hasUsableMedia = hasUsableMedia;
// Test hook: override the sender re-upload cap (default 25000ms).
module.exports.__setReuploadTimeoutMs = (ms) => { REUPLOAD_TIMEOUT_MS = ms; };
