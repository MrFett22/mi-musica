"use strict";
// Storage, queue and playback. The screens live in ui.js.
const $ = id => document.getElementById(id);
const audio = $("audio");
let songs = [];          // metadata only; audio stays in IndexedDB

// ---- storage ----
const dbReady = new Promise((ok, fail) => {
  const r = indexedDB.open("mi-musica", 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore("songs", { keyPath: "id", autoIncrement: true });
    r.result.createObjectStore("audio");
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});
async function tx(mode, work) {
  const db = await dbReady;
  return new Promise((ok, fail) => {
    const t = db.transaction(["songs", "audio"], mode);
    let out;
    t.oncomplete = () => ok(out);
    t.onerror = t.onabort = () => fail(t.error);
    work(t.objectStore("songs"), t.objectStore("audio"), v => (out = v));
  });
}
const loadSongs = () => tx("readonly", (s, a, set) => { s.getAll().onsuccess = e => set(e.target.result); });
const loadAudio = id => tx("readonly", (s, a, set) => { a.get(id).onsuccess = e => set(e.target.result); });
const saveSong = (meta, data) => tx("readwrite", (s, a) => {
  s.add(meta).onsuccess = e => a.put(data, e.target.result);
});
const saveAudio = (id, blob) => tx("readwrite", (s, a) => { a.put(blob, id); });
const saveMeta = song => tx("readwrite", s => { s.put(song); });
const removeSong = id => tx("readwrite", (s, a) => { s.delete(id); a.delete(id); });

// ---- import ----
const TYPES = { m4a: "audio/mp4", mp4: "audio/mp4", mp3: "audio/mpeg", opus: "audio/ogg", ogg: "audio/ogg", wav: "audio/wav", flac: "audio/flac", aac: "audio/aac" };
function describe(file) {
  const name = file.name.normalize("NFC");
  const ext = name.split(".").pop().toLowerCase();
  const base = name.replace(/\.[^.]+$/, "");
  const cut = base.indexOf(" - ");
  return {
    name, size: file.size, type: TYPES[ext] || file.type,
    artist: cut > 0 ? base.slice(0, cut) : "", title: cut > 0 ? base.slice(cut + 3) : base
  };
}
$("file").addEventListener("change", async e => {
  const files = [...e.target.files];
  let added = 0, repeated = 0;
  const failed = [];
  for (const [i, file] of files.entries()) {
    say(`Importando ${i + 1} de ${files.length}…`);
    const meta = describe(file);
    if (!meta.type.startsWith("audio/")) { failed.push(`${meta.name} (no es audio)`); continue; }
    if (songs.some(s => s.name === meta.name && s.size === meta.size)) { repeated++; continue; }
    try {
      await saveSong(meta, new Blob([await file.arrayBuffer()], { type: meta.type }));
      songs.push(meta);
      added++;
    } catch (err) {
      failed.push(`${meta.name} (${err && err.name === "QuotaExceededError" ? "sin espacio" : "error al guardar"})`);
    }
  }
  e.target.value = "";
  if (added && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await refresh();
  if (added) await rebuild();
  analyse();
  say(`${added} importadas` + (repeated ? `, ${repeated} ya estaban` : "") + (failed.length ? `. No se pudo: ${failed.join(", ")}` : ""));
});

// ---- queue ----
// Consecutive songs in the same format are joined into one continuous file (a
// "unit"). Moving between songs of a unit is only a seek, so playback survives
// a locked screen. Any other format is a unit of its own.
const MAX_BYTES = 3.5e9; // joined files use 32-bit offsets
const parsed = new Map(); // id -> sample tables, or null
const blobs = new Map();  // id -> audio file
const lyrics = new Map(); // id -> { timed, lines: [{ at, text }] }
let units = [];           // { url, segs: [{ song, start, end }] }
let unit = null, seg = null;
let building = Promise.resolve();
let shuffle = localStorage.getItem("shuffle") === "1";

// ---- playlists ----
// [{ id, name, songs: [song ids] }]. "Me gusta" always exists and goes first.
const LIKES = "likes";
let lists = [];
try { lists = JSON.parse(localStorage.getItem("lists")) || []; } catch {}
if (!lists.some(l => l.id === LIKES)) lists.unshift({ id: LIKES, name: "Me gusta", songs: [] });
let source = localStorage.getItem("source") || null; // list that is playing, or null for every song
const listOf = id => lists.find(l => l.id === id);
const songsOf = list => list.songs.map(id => songs.find(s => s.id === id)).filter(Boolean);
const saveLists = () => localStorage.setItem("lists", JSON.stringify(lists));
function createList(name) {
  const list = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, songs: [] };
  lists.push(list);
  saveLists();
  return list;
}

// The shuffled order is baked into the joined file, current song first, so it
// also works with the screen locked.
function queueOrder(current) {
  const list = source ? songsOf(listOf(source)) : [...songs];
  // Taken off the list while it plays: let it finish, where it was.
  if (current && !list.includes(current)) list.splice(Math.max(order().findIndex(s => s.id === current.id), 0), 0, current);
  if (!shuffle) return list;
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  const i = list.indexOf(current);
  if (i > 0) list.unshift(...list.splice(i, 1));
  return list;
}

async function audioBlob(song) {
  const data = await loadAudio(song.id);
  if (!data) throw new Error(`Falta el audio de ${song.title}`);
  if (data instanceof Blob) return data;
  // Version 1 stored raw bytes; a Blob can stay on disk instead of in memory.
  const blob = new Blob([data], { type: song.type });
  await saveAudio(song.id, blob);
  return loadAudio(song.id);
}
// Covers are 1200 px wide; a list full of those would exhaust a phone's memory.
// Also picks the cover's main color (hue and saturation) for the background.
const LOOK = 6; // raise to redo saved thumbnails
async function look(cover) {
  const url = URL.createObjectURL(cover);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const draw = size => {
      const c = document.createElement("canvas"), side = Math.min(img.naturalWidth, img.naturalHeight);
      c.width = c.height = size;
      const g = c.getContext("2d");
      g.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
      return { c, g };
    };
    const px = draw(32).g.getImageData(0, 0, 32, 32).data;
    let x = 0, y = 0, sum = 0;
    for (let i = 0; i < px.length; i += 4) {
      const [r, g, b] = [px[i] / 255, px[i + 1] / 255, px[i + 2] / 255];
      const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
      if (!d) continue;
      const hue = (max === r ? (g - b) / d : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * Math.PI / 3;
      x += Math.cos(hue) * d * d;
      y += Math.sin(hue) * d * d;
      sum += d;
    }
    const tint = [Math.round((Math.atan2(y, x) * 180 / Math.PI + 360) % 360), Math.round(Math.min(sum / 1024 * 1.5, 0.5) * 100)];
    const thumb = await new Promise(ok => draw(320).c.toBlob(ok, "image/jpeg", 0.85));
    return { thumb, tint };
  } catch { return { thumb: null, tint: null }; } finally { URL.revokeObjectURL(url); }
}
function readLyrics(text) {
  const timed = [], loose = [];
  for (const raw of (text || "").split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const words = raw.replace(/\[[^\]]*\]|<\d+:[\d.]+>/g, "").trim();
    for (const m of stamps) timed.push({ at: m[1] * 60 + +m[2], text: words || "♪" });
    if (!stamps.length && words) loose.push({ at: null, text: words });
  }
  timed.sort((a, b) => a.at - b.at);
  const lines = timed.length ? timed.filter((l, i) => l.text !== "♪" || (i && timed[i - 1].text !== "♪")) : loose;
  return lines.some(l => l.text !== "♪") ? { timed: timed.length > 0, lines } : null;
}
// Opens each file once per session; tags and thumbnails are saved for the next.
async function prepare(list) {
  let changed = false;
  for (const song of list) {
    if (parsed.has(song.id)) continue;
    try {
      const blob = await audioBlob(song), { tables, tags } = await Mp4.read(blob);
      blobs.set(song.id, blob);
      parsed.set(song.id, tables);
      lyrics.set(song.id, readLyrics(tags.lyrics));
      if (song.tagged && song.look === LOOK) continue;
      if (!song.tagged) {
        song.tagged = true;
        song.title = tags.title || song.title;
        song.artist = song.artist || tags.artist || ""; // the file name lists every artist
        song.album = tags.album || "";
        song.cover = tags.cover || null;
      }
      song.look = LOOK;
      if (song.cover) Object.assign(song, await look(coverBlob(song)));
      dropThumb(song.id);
      changed = true;
      await saveMeta(song);
    } catch (err) { say(err.message); }
  }
  if (changed) { sortSongs(); render(); }
}

// Draws each song's loudness once, one song at a time and only on screen, as
// decoding is heavy. A note is left before each attempt: if a file ever makes
// iOS close the app, it is skipped from then on instead of failing forever.
const WAVE_BARS = 68;
let analysing = false;
async function analyse() {
  if (analysing || !window.OfflineAudioContext) return;
  analysing = true;
  try {
    for (;;) {
      const missing = songs.filter(s => !s.wave && blobs.has(s.id));
      const song = missing.find(s => seg && s.id === seg.song.id) || missing[0];
      if (!song) break;
      if (document.hidden) await new Promise(ok => document.addEventListener("visibilitychange", ok, { once: true }));
      while (audio.seeking || (pending !== null && !audio.paused)) await new Promise(ok => setTimeout(ok, 500));
      let wave = [];
      if (localStorage.getItem("waveTry") !== String(song.id)) {
        localStorage.setItem("waveTry", song.id);
        wave = await loudness(blobs.get(song.id)).catch(() => []);
      }
      localStorage.removeItem("waveTry");
      // The list may have been reloaded, or the song removed, meanwhile.
      const live = songs.find(s => s.id === song.id);
      song.wave = wave;
      if (live) { live.wave = wave; await saveMeta(live); onWave(live); }
      await new Promise(ok => setTimeout(ok, 250));
    }
  } catch (err) { console.warn("onda:", err); } finally { analysing = false; }
}
async function loudness(blob) {
  const ctx = new OfflineAudioContext(1, 8000, 8000); // a low rate keeps memory small
  const data = (await ctx.decodeAudioData(await blob.arrayBuffer())).getChannelData(0);
  const out = [];
  for (let k = 0; k < WAVE_BARS; k++) {
    const from = Math.floor(k * data.length / WAVE_BARS), to = Math.floor((k + 1) * data.length / WAVE_BARS);
    let sum = 0;
    for (let i = from; i < to; i += 2) sum += data[i] * data[i];
    out.push(Math.sqrt(sum / Math.max((to - from) / 2, 1)));
  }
  const floor = Math.min(...out) * 0.6, range = Math.max(...out) - floor;
  return range > 0 ? out.map(v => Math.round(8 + 92 * Math.pow((v - floor) / range, 1.3))) : [];
}
const coverBlob = song => song.cover && blobs.has(song.id) ? blobs.get(song.id).slice(song.cover.start, song.cover.end, song.cover.type) : null;

function makeUnits(list) {
  const out = [];
  let run = null;
  for (const song of list) {
    const blob = blobs.get(song.id);
    if (!blob) continue;
    const p = parsed.get(song.id);
    if (p && run && run.key === p.key && run.bytes + p.blob.size < MAX_BYTES) { run.parts.push(p); run.bytes += p.blob.size; }
    else out.push(run = { key: p && p.key, parts: p ? [p] : null, blob, bytes: blob.size, segs: [] });
    const from = run.segs.length ? run.segs[run.segs.length - 1].end : 0;
    run.segs.push({ song, start: from, end: p ? from + p.seconds : Infinity });
    if (!p) run = null;
  }
  return out.map(u => ({ segs: u.segs, url: URL.createObjectURL(u.parts ? Mp4.join(u.parts) : u.blob) }));
}
// Puts the queue in the player. Must stay synchronous: iOS only allows the
// first play() directly inside the tap.
function swap(song, offset, start) {
  if (source && !(listOf(source) && songsOf(listOf(source)).length)) source = null;
  const old = units;
  units = makeUnits(queueOrder(song));
  built = queueKey();
  localStorage.setItem("source", source || "");
  const at = song && units.find(u => u.segs.some(s => s.song.id === song.id));
  if (at) load(at, at.segs.find(s => s.song.id === song.id), offset, start);
  else if (seg) stop();
  else { unit = null; if (units.length) audio.src = units[0].url; }
  old.forEach(u => URL.revokeObjectURL(u.url));
}
let built = "", busy = 0;
const queueKey = () => `${source}|${(source && listOf(source) ? listOf(source).songs : songs.map(s => s.id)).join()}`;
function rebuild(force) {
  busy++;
  building = building.then(async () => {
    await prepare([...songs]);
    if (!force && units.length && built === queueKey()) return;
    swap(seg && songs.find(s => s.id === seg.song.id), elapsed(), !audio.paused);
  }).catch(err => say(`No se pudo preparar la música: ${err.message}`)).finally(() => { busy--; });
  return building;
}

// ---- playback ----
const now = () => pending ?? audio.currentTime;
const elapsed = () => seg ? Math.max(0, now() - seg.start) : 0;
const length = () => seg ? (isFinite(seg.end) ? seg.end : audio.duration) - seg.start : NaN;
let pending = null; // position asked for and not reached yet

function load(u, s, offset, start) {
  unit = u;
  if (audio.src !== u.url) audio.src = u.url;
  audio.loop = units.length === 1; // one unit: the queue repeats without ever ending
  // The small margin keeps rounding from landing on the previous song.
  const t = s.start + offset + (s.start && !offset ? 0.02 : 0);
  seekTo(t);
  show(s);
  if (start) begin();
}
// iOS can hang on a seek made before playback has started, and every later seek
// then queues behind it: the old song keeps sounding and taps do nothing. So
// while paused the position is only noted, and the player moves on play.
function seekTo(t) {
  pending = t;
  tries = 0;
  if (!audio.paused) go();
  position();
}
let tries = 0, watch = 0;
function go() {
  if (pending === null) return;
  clearTimeout(watch);
  watch = setTimeout(check, 2000);
  if (audio.readyState >= 1) audio.currentTime = pending;
  else audio.muted = true; // the start of the queue must not be heard meanwhile
}
const arrived = () => pending === null || (!audio.seeking && audio.currentTime > pending - 1 && audio.currentTime < pending + 8);
function settleSeek() {
  if (!arrived()) return false;
  clearTimeout(watch);
  pending = null;
  audio.muted = false;
  return true;
}
// Rescue for a seek that got lost: ask again, then reopen the file and, as a
// last resort, seek only once it is already playing (muted).
function check() {
  if (settleSeek() || audio.paused) return;
  if (audio.readyState < 1 && tries < 1) { tries++; watch = setTimeout(check, 4000); return; }
  if (++tries > 4) {
    say(`No se pudo saltar a la canción (${audio.readyState}/${audio.seeking ? 1 : 0}/${Math.round(audio.currentTime)}/${Math.round(pending)})`);
    pending = null;
    audio.muted = false;
    return;
  }
  if (tries > 1 || audio.seeking) {
    audio.src = unit.url;
    audio.muted = true;
    watch = setTimeout(check, 3000);
    begin(false);
  }
  else go();
}
function begin(move = true) {
  if (move) go();
  return audio.play().catch(err => {
    if (err.name === "NotAllowedError") say("Toca el botón de reproducir para empezar.");
    else if (err.name !== "AbortError") say(`No se pudo reproducir: ${err.message}`);
  });
}
audio.addEventListener("loadedmetadata", () => { if (pending !== null && !audio.paused && tries < 2) go(); });
audio.addEventListener("playing", () => { if (pending !== null && !audio.seeking && !settleSeek()) go(); });
audio.addEventListener("seeked", settleSeek);
audio.addEventListener("play", () => { if (pending !== null && !audio.seeking && tries < 2) go(); });
let asked = null; // only the last song tapped while preparing is played
async function play(song) {
  if (!song) return;
  asked = song;
  const find = () => units.find(u => u.segs.some(s => s.song.id === song.id));
  let u = find();
  if (!u) { say("Preparando la música…"); await building; say(""); if (asked !== song) return; u = find(); }
  if (u) load(u, u.segs.find(s => s.song.id === song.id), 0, true);
}
// Plays a song as part of a list, or of all the songs when "from" is null.
async function playFrom(from, song, force) {
  if (!force && from === source && units.length && built === queueKey()) return play(song);
  source = from;
  if (!busy) return swap(song, 0, true);
  asked = song;
  say("Preparando la música…");
  await rebuild(force);
  say("");
  if (asked === song) play(song);
}
function stop() {
  audio.pause();
  clearTimeout(watch);
  audio.muted = false;
  seg = unit = pending = null;
  localStorage.removeItem("place");
  onStop();
}
const order = () => units.flatMap(u => u.segs.map(s => s.song));
function neighbour(step) {
  const list = order(), i = list.findIndex(s => seg && s.id === seg.song.id);
  return list.length ? list[(i + step + list.length) % list.length] : null;
}
const toggle = () => { if (audio.paused) begin(); else audio.pause(); };
const next = () => play(neighbour(1));
const jump = t => { const d = length(); if (isFinite(d)) seekTo(seg.start + Math.min(Math.max(t, 0.02), Math.max(d - 0.3, 0.02))); };
const prev = () => { if (elapsed() > 3) jump(0); else play(neighbour(-1)); };

function setShuffle(on) {
  shuffle = on;
  localStorage.setItem("shuffle", on ? "1" : "0");
}
function toggleShuffle() {
  setShuffle(!shuffle);
  // With nothing loaded, start on a random song right away: iOS only allows
  // the first play() directly inside the tap.
  if (shuffle && !seg && units.length) { const list = order(); play(list[Math.floor(Math.random() * list.length)]); }
  mark();
  rebuild(true);
}
audio.addEventListener("ended", next); // only between units of different formats
audio.addEventListener("error", () => { if (seg) say("Este archivo no se puede reproducir en este dispositivo."); });
for (const ev of ["play", "pause"]) audio.addEventListener(ev, () => {
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
});

let coverUrl = null;
function show(s) {
  const same = !!seg && seg.song.id === s.song.id && coverUrl;
  seg = s;
  const song = s.song;
  if (!same) {
    const old = coverUrl, cover = coverBlob(song);
    coverUrl = cover && URL.createObjectURL(cover);
    if (old) setTimeout(() => URL.revokeObjectURL(old), 10000); // iOS may still be reading it
  }
  if ("mediaSession" in navigator) navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title, artist: song.artist, album: song.album || "",
    artwork: [coverUrl ? { src: coverUrl, type: song.cover.type } : { src: new URL("icon-512.png", location.href).href, sizes: "512x512", type: "image/png" }]
  });
  onSong(song, !same);
  savePlace();
}

// ---- resume ----
let savedAt = 0;
function savePlace() {
  if (!seg) return;
  savedAt = Date.now();
  localStorage.setItem("place", JSON.stringify({ id: seg.song.id, at: elapsed() }));
}
audio.addEventListener("timeupdate", () => { if (Date.now() - savedAt > 4000) savePlace(); });
for (const ev of ["pause", "seeked"]) audio.addEventListener(ev, savePlace);
addEventListener("pagehide", savePlace);
document.addEventListener("visibilitychange", () => { if (document.hidden) savePlace(); });
function resume() {
  let place = null;
  try { place = JSON.parse(localStorage.getItem("place")); } catch {}
  const u = place && units.find(u => u.segs.some(s => s.song.id === place.id));
  if (!u || seg) return;
  const s = u.segs.find(s => s.song.id === place.id);
  load(u, s, Math.min(place.at || 0, Math.max(s.end - s.start - 1, 0)), false);
}

const clock = s => isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "0:00";
function position() {
  if (!unit || (pending === null && audio.seeking)) return;
  const here = unit.segs.find(s => now() < s.end) || unit.segs[unit.segs.length - 1];
  if (here !== seg) show(here);
  const d = length();
  if (!(d > 0 && isFinite(d))) return;
  if ("mediaSession" in navigator && navigator.mediaSession.setPositionState)
    navigator.mediaSession.setPositionState({ duration: d, position: Math.min(elapsed(), d), playbackRate: 1 });
  onTime();
}
for (const ev of ["timeupdate", "durationchange", "seeked"]) audio.addEventListener(ev, position);
// iOS drops these unless audio is already playing, and then falls back to its
// own 10-second skip buttons. It forgets them again when the audio session
// closes, so they are registered on every "playing", not once at startup.
function lockScreenControls() {
  if (!("mediaSession" in navigator)) return;
  const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch {} };
  on("seekbackward", null);
  on("seekforward", null);
  on("play", () => begin());
  on("pause", () => audio.pause());
  on("nexttrack", next);
  on("previoustrack", prev);
  on("seekto", e => jump(e.seekTime));
}
audio.addEventListener("playing", () => { lockScreenControls(); setTimeout(lockScreenControls, 500); });

const sortSongs = () => songs.sort((a, b) => a.artist.localeCompare(b.artist, "es") || a.title.localeCompare(b.title, "es"));
const summary = () => `${songs.length} ${songs.length === 1 ? "canción" : "canciones"}` + (units.length > 1 ? ". Hay formatos distintos: puede pararse entre algunas con la pantalla bloqueada" : "");
