"use strict";
const $ = id => document.getElementById(id);
const audio = $("audio");
const ICON = { play: "M7 4v16l13-8z", pause: "M6 4h4v16H6zM14 4h4v16h-4z" };
let songs = [];          // metadata only; audio stays in IndexedDB
let seeking = false;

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
  say(`${added} importadas` + (repeated ? `, ${repeated} ya estaban` : "") + (failed.length ? `. No se pudo: ${failed.join(", ")}` : ""));
});

// ---- queue ----
// Consecutive songs in the same format are joined into one continuous file (a
// "unit"). Moving between songs of a unit is only a seek, so playback survives
// a locked screen. Any other format is a unit of its own.
const MAX_BYTES = 3.5e9; // joined files use 32-bit offsets
const parsed = new Map(); // id -> sample tables, or null
const blobs = new Map();  // id -> audio file
let units = [];           // { url, segs: [{ song, start, end }] }
let unit = null, seg = null;
let building = Promise.resolve();
let shuffle = localStorage.getItem("shuffle") === "1";

// The shuffled order is baked into the joined file, current song first, so it
// also works with the screen locked.
function queueOrder() {
  const list = [...songs];
  if (!shuffle) return list;
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  const i = seg ? list.findIndex(s => s.id === seg.song.id) : -1;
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
async function thumbnail(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement("canvas"), side = Math.min(img.naturalWidth, img.naturalHeight);
    c.width = c.height = 160;
    c.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 160, 160);
    return await new Promise(ok => c.toBlob(ok, "image/jpeg", 0.85));
  } catch { return null; } finally { URL.revokeObjectURL(url); }
}
// Opens each file once per session; tags and thumbnails are saved for the next.
async function prepare(list) {
  let changed = false;
  for (const song of list) {
    if (!parsed.has(song.id)) {
      try {
        const blob = await audioBlob(song), { tables, tags } = await Mp4.read(blob);
        blobs.set(song.id, blob);
        parsed.set(song.id, tables);
        if (!song.tagged) {
          song.tagged = true;
          song.title = tags.title || song.title;
          song.artist = song.artist || tags.artist || ""; // the file name lists every artist
          song.album = tags.album || "";
          song.cover = tags.cover || null;
          if (song.cover) song.thumb = await thumbnail(coverBlob(song));
          changed = true;
          await saveMeta(song);
        }
      } catch (err) { say(err.message); }
    }
  }
  if (changed) { sortSongs(); render(); }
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
function rebuild() {
  building = building.then(async () => {
    await prepare([...songs]);
    const fresh = makeUnits(queueOrder()), old = units;
    units = fresh;
    const playing = !audio.paused;
    const at = seg && fresh.find(u => u.segs.some(s => s.song.id === seg.song.id));
    if (at) load(at, at.segs.find(s => s.song.id === seg.song.id), elapsed(), playing);
    else if (seg) stop();
    else if (fresh.length) { unit = null; audio.src = fresh[0].url; }
    old.forEach(u => URL.revokeObjectURL(u.url));
  }).catch(err => say(`No se pudo preparar la música: ${err.message}`));
  return building;
}

// ---- playback ----
const now = () => pending ?? audio.currentTime;
const elapsed = () => seg ? Math.max(0, now() - seg.start) : 0;
const length = () => seg ? (isFinite(seg.end) ? seg.end : audio.duration) - seg.start : NaN;
let pending = null; // position waiting for the file to load

function load(u, s, offset, start) {
  unit = u;
  if (audio.src !== u.url) audio.src = u.url;
  audio.loop = units.length === 1; // one unit: the queue repeats without ever ending
  // The small margin keeps rounding from landing on the previous song.
  const t = s.start + offset + (s.start && !offset ? 0.02 : 0);
  seekTo(t);
  show(s);
  if (start) audio.play().catch(err => { if (err.name !== "AbortError") say(`No se pudo reproducir: ${err.message}`); });
}
// Before the file loads the position is only noted; muted so that the start of
// the queue is not heard meanwhile.
function seekTo(t) {
  if (audio.readyState >= 1) { pending = null; audio.currentTime = t; }
  else { pending = t; audio.muted = true; position(); }
}
audio.addEventListener("loadedmetadata", () => {
  if (pending !== null) { audio.currentTime = pending; pending = null; }
  audio.muted = false;
});
async function play(song) {
  if (!song) return;
  const find = () => units.find(u => u.segs.some(s => s.song.id === song.id));
  let u = find();
  if (!u) { say("Preparando la música…"); await building; say(""); u = find(); }
  if (u) load(u, u.segs.find(s => s.song.id === song.id), 0, true);
}
function stop() {
  audio.pause();
  seg = unit = pending = null;
  $("player").hidden = true;
  localStorage.removeItem("place");
  mark();
}
const order = () => units.flatMap(u => u.segs.map(s => s.song));
function neighbour(step) {
  const list = order(), i = list.findIndex(s => seg && s.id === seg.song.id);
  return list.length ? list[(i + step + list.length) % list.length] : null;
}
const toggle = () => audio.paused ? audio.play().catch(err => say(err.message)) : audio.pause();
const next = () => play(neighbour(1));
const jump = t => { const d = length(); if (isFinite(d)) seekTo(seg.start + Math.min(Math.max(t, 0.02), Math.max(d - 0.3, 0.02))); };
const prev = () => { if (elapsed() > 3) jump(0); else play(neighbour(-1)); };

$("play").onclick = toggle;
$("shuffle").onclick = () => {
  shuffle = !shuffle;
  localStorage.setItem("shuffle", shuffle ? "1" : "0");
  // With nothing loaded, start on a random song right away: iOS only allows
  // the first play() directly inside the tap.
  if (shuffle && !seg && units.length) { const list = order(); play(list[Math.floor(Math.random() * list.length)]); }
  mark();
  rebuild();
};
$("next").onclick = next;
$("prev").onclick = prev;
audio.addEventListener("ended", next); // only between units of different formats
audio.addEventListener("error", () => { if (seg) say("Este archivo no se puede reproducir en este dispositivo."); });
for (const ev of ["play", "pause"]) audio.addEventListener(ev, () => {
  $("play").querySelector("path").setAttribute("d", audio.paused ? ICON.play : ICON.pause);
  $("play").setAttribute("aria-label", audio.paused ? "Reproducir" : "Pausar");
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
});

let coverUrl = null;
function show(s) {
  const same = seg && seg.song.id === s.song.id && coverUrl;
  seg = s;
  const song = s.song;
  $("player").hidden = false;
  $("title").textContent = song.title;
  $("artist").textContent = song.artist;
  if (!same) {
    const old = coverUrl, cover = coverBlob(song);
    coverUrl = cover && URL.createObjectURL(cover);
    if (old) setTimeout(() => URL.revokeObjectURL(old), 10000); // iOS may still be reading it
    $("art").hidden = !coverUrl;
    if (coverUrl) $("art").src = coverUrl; else $("art").removeAttribute("src");
  }
  if ("mediaSession" in navigator) navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title, artist: song.artist, album: song.album || "",
    artwork: [coverUrl ? { src: coverUrl, type: song.cover.type } : { src: new URL("icon-512.png", location.href).href, sizes: "512x512", type: "image/png" }]
  });
  mark();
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
  if (!unit || audio.seeking) return;
  const here = unit.segs.find(s => now() < s.end) || unit.segs[unit.segs.length - 1];
  if (here !== seg) show(here);
  const d = length();
  $("dur").textContent = clock(d);
  if (!(d > 0 && isFinite(d))) return;
  if ("mediaSession" in navigator && navigator.mediaSession.setPositionState)
    navigator.mediaSession.setPositionState({ duration: d, position: Math.min(elapsed(), d), playbackRate: 1 });
  if (seeking) return;
  $("cur").textContent = clock(elapsed());
  $("seek").value = elapsed() / d * 1000;
}
for (const ev of ["timeupdate", "durationchange", "seeked"]) audio.addEventListener(ev, position);
$("seek").addEventListener("input", e => { seeking = true; $("cur").textContent = clock(e.target.value / 1000 * length()); });
$("seek").addEventListener("change", e => { seeking = false; jump(e.target.value / 1000 * length()); });

// iOS drops these unless audio is already playing, and then falls back to its
// own 10-second skip buttons. It forgets them again when the audio session
// closes, so they are registered on every "playing", not once at startup.
function lockScreenControls() {
  if (!("mediaSession" in navigator)) return;
  const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch {} };
  on("seekbackward", null);
  on("seekforward", null);
  on("play", () => audio.play().catch(() => {}));
  on("pause", () => audio.pause());
  on("nexttrack", next);
  on("previoustrack", prev);
  on("seekto", e => jump(e.seekTime));
}
audio.addEventListener("playing", () => { lockScreenControls(); setTimeout(lockScreenControls, 500); });

// ---- screen ----
function say(text) { $("status").textContent = text; }
const rows = new Map(); // id -> list item
const plain = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const thumbs = new Map(); // id -> blob URL
function thumbUrl(song) {
  if (song.thumb && !thumbs.has(song.id)) thumbs.set(song.id, URL.createObjectURL(song.thumb));
  return thumbs.get(song.id);
}
function render() {
  $("empty").hidden = songs.length > 0;
  $("tools").hidden = songs.length < 2;
  rows.clear();
  $("list").replaceChildren(...songs.map(song => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.className = "song";
    const pic = document.createElement(song.thumb ? "img" : "i");
    pic.className = "thumb";
    if (song.thumb) { pic.alt = ""; pic.src = thumbUrl(song); }
    const text = document.createElement("div");
    const t = document.createElement("strong"), a = document.createElement("span");
    t.textContent = song.title;
    a.textContent = song.artist || "Artista desconocido";
    text.append(t, a);
    b.append(pic, text);
    b.onclick = () => play(song);
    const x = document.createElement("button");
    x.className = "del";
    x.textContent = "×";
    x.setAttribute("aria-label", `Quitar ${song.title}`);
    x.onclick = () => del(song);
    li.append(b, x);
    li.dataset.text = plain(`${song.title} ${song.artist} ${song.album || ""}`);
    rows.set(song.id, li);
    return li;
  }));
  mark();
  filter();
}
function mark() {
  $("shuffle").setAttribute("aria-pressed", shuffle);
  for (const [id, li] of rows) li.classList.toggle("active", !!seg && id === seg.song.id);
}
function filter() {
  const words = plain($("search").value).split(/\s+/).filter(Boolean);
  let found = 0;
  for (const li of rows.values()) {
    li.hidden = !words.every(w => li.dataset.text.includes(w));
    if (!li.hidden) found++;
  }
  $("none").hidden = found > 0 || !songs.length;
}
$("search").addEventListener("input", filter);
$("search").addEventListener("keydown", e => { if (e.key === "Enter") e.target.blur(); });
async function del(song) {
  if (!confirm(`¿Quitar "${song.title}" de la app?`)) return;
  await removeSong(song.id);
  say(`Se quitó "${song.title}"`);
  parsed.delete(song.id);
  blobs.delete(song.id);
  if (thumbs.has(song.id)) { URL.revokeObjectURL(thumbs.get(song.id)); thumbs.delete(song.id); }
  if (seg && seg.song.id === song.id) stop();
  await refresh();
  await rebuild();
}
const sortSongs = () => songs.sort((a, b) => a.artist.localeCompare(b.artist, "es") || a.title.localeCompare(b.title, "es"));
async function refresh() {
  songs = await loadSongs();
  sortSongs();
  render();
}
refresh().then(async () => {
  if (!songs.length) return;
  say("Preparando la música…");
  await rebuild();
  resume();
  const apart = units.length - 1;
  say(`${songs.length} canciones guardadas` + (apart > 0 ? ". Hay formatos distintos: puede pararse entre algunas con la pantalla bloqueada" : ""));
},
  err => say(`No se pudo abrir el almacenamiento: ${err.message}`));
if ("serviceWorker" in navigator && navigator.serviceWorker.controller)
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (!seg) location.reload(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(err => say(`Sin modo offline: ${err.message}`));
