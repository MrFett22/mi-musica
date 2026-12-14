"use strict";
const $ = id => document.getElementById(id);
const audio = $("audio");
const ICON = { play: "M7 4v16l13-8z", pause: "M6 4h4v16H6zM14 4h4v16h-4z" };
let songs = [];          // metadata only; audio stays in IndexedDB
let current = null;      // id of the loaded song
let seeking = false;
let request = 0;         // ignores slow loads superseded by a newer tap
const urls = new Map();  // id -> blob URL for the current song and its neighbours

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
      await saveSong(meta, await file.arrayBuffer());
      songs.push(meta);
      added++;
    } catch (err) {
      failed.push(`${meta.name} (${err && err.name === "QuotaExceededError" ? "sin espacio" : "error al guardar"})`);
    }
  }
  e.target.value = "";
  if (added && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await refresh();
  preload();
  say(`${added} importadas` + (repeated ? `, ${repeated} ya estaban` : "") + (failed.length ? `. No se pudo: ${failed.join(", ")}` : ""));
});

// ---- playback ----
const indexOf = id => songs.findIndex(s => s.id === id);
const neighbour = step => songs.length ? songs[(indexOf(current) + step + songs.length) % songs.length] : null;

async function urlFor(song) {
  if (urls.has(song.id)) return urls.get(song.id);
  const data = await loadAudio(song.id);
  if (!data) throw new Error("No se encontró el audio guardado");
  if (!urls.has(song.id)) urls.set(song.id, URL.createObjectURL(new Blob([data], { type: song.type })));
  return urls.get(song.id);
}
// Neighbours are kept ready because iOS may suspend the page between songs
// when the screen is locked; a ready URL lets "ended" start the next at once.
async function preload() {
  if (current === null) return;
  const keep = [neighbour(0), neighbour(1), neighbour(-1)].filter(Boolean);
  const ids = new Set(keep.map(s => s.id));
  for (const [id, url] of urls) if (!ids.has(id)) { URL.revokeObjectURL(url); urls.delete(id); }
  for (const s of keep) await urlFor(s).catch(() => {});
}
function start(song, url) {
  current = song.id;
  audio.src = url;
  audio.play().catch(err => { if (err.name !== "AbortError") say(`No se pudo reproducir: ${err.message}`); });
  $("player").hidden = false;
  $("title").textContent = song.title;
  $("artist").textContent = song.artist;
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.title, artist: song.artist,
      artwork: [{ src: new URL("icon-512.png", location.href).href, sizes: "512x512", type: "image/png" }]
    });
  }
  render();
  preload();
}
function play(song) {
  if (!song) return;
  const mine = ++request;
  if (urls.has(song.id)) return start(song, urls.get(song.id));
  urlFor(song).then(url => { if (mine === request) start(song, url); }, err => say(err.message));
}
const toggle = () => audio.paused ? audio.play().catch(err => say(err.message)) : audio.pause();
const next = () => play(neighbour(1));
const prev = () => { if (audio.currentTime > 3) audio.currentTime = 0; else play(neighbour(-1)); };

$("play").onclick = toggle;
$("next").onclick = next;
$("prev").onclick = prev;
audio.addEventListener("ended", next);
audio.addEventListener("error", () => { if (audio.getAttribute("src")) say("Este archivo no se puede reproducir en este dispositivo."); });
for (const ev of ["play", "pause"]) audio.addEventListener(ev, () => {
  $("play").querySelector("path").setAttribute("d", audio.paused ? ICON.play : ICON.pause);
  $("play").setAttribute("aria-label", audio.paused ? "Reproducir" : "Pausar");
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
});

const clock = s => isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "0:00";
function position() {
  const d = audio.duration;
  $("dur").textContent = clock(d);
  if (seeking) return;
  $("cur").textContent = clock(audio.currentTime);
  $("seek").value = d > 0 && isFinite(d) ? audio.currentTime / d * 1000 : 0;
  if (d > 0 && isFinite(d) && "mediaSession" in navigator && navigator.mediaSession.setPositionState)
    navigator.mediaSession.setPositionState({ duration: d, position: Math.min(audio.currentTime, d), playbackRate: audio.playbackRate });
}
for (const ev of ["timeupdate", "durationchange", "seeked"]) audio.addEventListener(ev, position);
$("seek").addEventListener("input", e => { seeking = true; $("cur").textContent = clock(e.target.value / 1000 * audio.duration); });
$("seek").addEventListener("change", e => { seeking = false; if (isFinite(audio.duration)) audio.currentTime = e.target.value / 1000 * audio.duration; });

if ("mediaSession" in navigator) {
  const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch {} };
  on("play", () => audio.play().catch(() => {}));
  on("pause", () => audio.pause());
  on("nexttrack", next);
  on("previoustrack", prev);
  on("seekto", e => { audio.currentTime = e.seekTime; });
}

// ---- screen ----
function say(text) { $("status").textContent = text; }
function render() {
  $("empty").hidden = songs.length > 0;
  $("list").replaceChildren(...songs.map(song => {
    const li = document.createElement("li");
    li.classList.toggle("active", song.id === current);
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
  if (song.id === current) {
    request++;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    current = null;
    $("player").hidden = true;
  }
  if (urls.has(song.id)) { URL.revokeObjectURL(urls.get(song.id)); urls.delete(song.id); }
  await refresh();
  preload();
}
async function refresh() {
  songs = await loadSongs();
  songs.sort((a, b) => a.artist.localeCompare(b.artist, "es") || a.title.localeCompare(b.title, "es"));
  render();
}
refresh().then(() => { if (songs.length) say(`${songs.length} canciones guardadas en este dispositivo`); },
  err => say(`No se pudo abrir el almacenamiento: ${err.message}`));
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(err => say(`Sin modo offline: ${err.message}`));
