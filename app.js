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
async function makeUnits(list) {
  const out = [];
  let run = null;
  for (const song of list) {
    let blob;
    try { blob = parsed.get(song.id)?.blob || await audioBlob(song); } catch (err) { say(err.message); continue; }
    if (!parsed.has(song.id)) parsed.set(song.id, await Mp4.parse(blob));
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
    const fresh = await makeUnits(queueOrder()), old = units;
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
const elapsed = () => seg ? Math.max(0, audio.currentTime - seg.start) : 0;
const length = () => seg ? (isFinite(seg.end) ? seg.end : audio.duration) - seg.start : NaN;
let pending = null; // position waiting for the file to load

function load(u, s, offset, start) {
  unit = u;
  if (audio.src !== u.url) audio.src = u.url;
  audio.loop = units.length === 1; // one unit: the queue repeats without ever ending
  // The small margin keeps rounding from landing on the previous song.
  const t = s.start + offset + (s.start && !offset ? 0.02 : 0);
  if (audio.readyState >= 1) { pending = null; audio.currentTime = t; }
  else { pending = t; audio.muted = true; }
  show(s);
  if (start) audio.play().catch(err => { if (err.name !== "AbortError") say(`No se pudo reproducir: ${err.message}`); });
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
  seg = unit = null;
  $("player").hidden = true;
  render();
}
const order = () => units.flatMap(u => u.segs.map(s => s.song));
function neighbour(step) {
  const list = order(), i = list.findIndex(s => seg && s.id === seg.song.id);
  return list.length ? list[(i + step + list.length) % list.length] : null;
}
const toggle = () => audio.paused ? audio.play().catch(err => say(err.message)) : audio.pause();
const next = () => play(neighbour(1));
const jump = t => { const d = length(); if (isFinite(d)) audio.currentTime = seg.start + Math.min(Math.max(t, 0.02), Math.max(d - 0.3, 0.02)); };
const prev = () => { if (elapsed() > 3) jump(0); else play(neighbour(-1)); };

$("play").onclick = toggle;
$("shuffle").onclick = () => {
  shuffle = !shuffle;
  localStorage.setItem("shuffle", shuffle ? "1" : "0");
  // With nothing loaded, start on a random song right away: iOS only allows
  // the first play() directly inside the tap.
  if (shuffle && !seg && units.length) { const list = order(); play(list[Math.floor(Math.random() * list.length)]); }
  render();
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

function show(s) {
  seg = s;
  $("player").hidden = false;
  $("title").textContent = s.song.title;
  $("artist").textContent = s.song.artist;
  if ("mediaSession" in navigator) navigator.mediaSession.metadata = new MediaMetadata({
    title: s.song.title, artist: s.song.artist,
    artwork: [{ src: new URL("icon-512.png", location.href).href, sizes: "512x512", type: "image/png" }]
  });
  render();
}
const clock = s => isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "0:00";
function position() {
  if (!unit || pending !== null || audio.seeking) return;
  const now = unit.segs.find(s => audio.currentTime < s.end) || unit.segs[unit.segs.length - 1];
  if (now !== seg) show(now);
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
function render() {
  $("empty").hidden = songs.length > 0;
  $("shuffle").hidden = songs.length < 2;
  $("shuffle").setAttribute("aria-pressed", shuffle);
  $("list").replaceChildren(...songs.map(song => {
    const li = document.createElement("li");
    li.classList.toggle("active", !!seg && song.id === seg.song.id);
    const b = document.createElement("button");
    b.className = "song";
    const t = document.createElement("strong"), a = document.createElement("span");
    t.textContent = song.title;
    a.textContent = song.artist || "Artista desconocido";
    b.append(t, a);
    b.onclick = () => play(song);
    const x = document.createElement("button");
    x.className = "del";
    x.textContent = "×";
    x.setAttribute("aria-label", `Quitar ${song.title}`);
    x.onclick = () => del(song);
    li.append(b, x);
    return li;
  }));
}
async function del(song) {
  if (!confirm(`¿Quitar "${song.title}" de la app?`)) return;
  await removeSong(song.id);
  say(`Se quitó "${song.title}"`);
  parsed.delete(song.id);
  if (seg && seg.song.id === song.id) stop();
  await refresh();
  await rebuild();
}
async function refresh() {
  songs = await loadSongs();
  songs.sort((a, b) => a.artist.localeCompare(b.artist, "es") || a.title.localeCompare(b.title, "es"));
  render();
}
refresh().then(async () => {
  if (!songs.length) return;
  say("Preparando la música…");
  await rebuild();
  const apart = units.length - 1;
  say(`${songs.length} canciones guardadas` + (apart > 0 ? ". Hay formatos distintos: puede pararse entre algunas con la pantalla bloqueada" : ""));
},
  err => say(`No se pudo abrir el almacenamiento: ${err.message}`));
if ("serviceWorker" in navigator && navigator.serviceWorker.controller)
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (!seg) location.reload(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(err => say(`Sin modo offline: ${err.message}`));
