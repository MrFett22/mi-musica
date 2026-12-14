"use strict";
// Everything on screen. Songs, queue and playback live in app.js.
const all = (q, root = document) => [...root.querySelectorAll(q)];
const still = matchMedia("(prefers-reduced-motion: reduce)");
const root = document.documentElement;
function say(text) { $("status").textContent = text; }
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---- views ----
let view = "library"; // library, player or words
function open(name) {
  view = name;
  if (name === "library") renderRecent();
  $("player").classList.toggle("open", name !== "library");
  $("words").classList.toggle("open", name === "words");
  $("library").inert = $("mini").inert = name !== "library";
  $("player").inert = name !== "player";
  $("words").inert = name !== "words";
  if (name === "player") center(false);
  if (name === "words") { touchedAt = 0; line = -1; follow(); }
}
const ACTIONS = {
  play: toggle, next, prev, shuffle: toggleShuffle,
  player: () => open("player"), words: () => open("words"), library: () => open("library"),
  search: () => {
    const show = $("find").hidden;
    $("find").hidden = !show;
    if (show) $("search").focus(); else { $("search").value = ""; filter(); }
  }
};
document.addEventListener("click", e => {
  const b = e.target.closest("[data-do]");
  if (b) ACTIONS[b.dataset.do]();
});
addEventListener("keydown", e => {
  if (e.key === "Escape" && !$("menu").open && view !== "library") open(view === "words" ? "player" : "library");
});

// ---- library ----
const rows = new Map();   // id -> list item
const thumbs = new Map(); // id -> blob URL
const plain = text => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
function thumbUrl(song) {
  if (song.thumb && !thumbs.has(song.id)) thumbs.set(song.id, URL.createObjectURL(song.thumb));
  return thumbs.get(song.id) || "icon-180.png";
}
function dropThumb(id) {
  if (thumbs.has(id)) URL.revokeObjectURL(thumbs.get(id));
  thumbs.delete(id);
}
function picture(song) {
  const img = el("img");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.src = thumbUrl(song);
  return img;
}
function label(song) {
  const text = el("span", "label");
  text.append(el("strong", "", song.title), el("small", "", song.artist || "Artista desconocido"));
  return text;
}
function render() {
  $("empty").hidden = songs.length > 0;
  $("mix").hidden = $("openSearch").hidden = songs.length < 2;
  rows.clear();
  $("list").replaceChildren(...songs.map(song => {
    const li = el("li"), b = el("button", "song"), more = el("button", "more");
    b.append(picture(song), label(song));
    b.onclick = () => play(song);
    more.innerHTML = '<svg class="ic"><use href="#i-more"/></svg>';
    more.setAttribute("aria-label", `Opciones de ${song.title}`);
    more.onclick = () => showMenu(song);
    li.append(b, more);
    li.dataset.text = plain(`${song.title} ${song.artist} ${song.album || ""}`);
    rows.set(song.id, li);
    return li;
  }));
  renderRecent();
  mark();
  filter();
}
function mark() {
  for (const b of all("[data-do=shuffle]")) b.setAttribute("aria-pressed", shuffle);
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
  $("recent").classList.toggle("off", words.length > 0);
}
$("search").addEventListener("input", filter);
$("search").addEventListener("keydown", e => { if (e.key === "Enter") e.target.blur(); });

// Recently played. Redrawn only on returning to the library, so covers do not
// move under the finger.
const recentIds = () => { try { return JSON.parse(localStorage.getItem("recent")) || []; } catch { return []; } };
function remember() {
  if (!seg || audio.paused) return;
  const id = seg.song.id, ids = recentIds();
  if (ids[0] !== id) localStorage.setItem("recent", JSON.stringify([id, ...ids.filter(x => x !== id)].slice(0, 12)));
}
audio.addEventListener("playing", remember);
function renderRecent() {
  const list = recentIds().map(id => songs.find(s => s.id === id)).filter(Boolean);
  $("recent").hidden = list.length < 3;
  $("recentRow").replaceChildren(...list.map(song => {
    const b = el("button");
    b.append(picture(song), label(song));
    b.onclick = () => play(song);
    return b;
  }));
}

// ---- song menu ----
let menuSong = null;
function showMenu(song) {
  menuSong = song;
  $("menuSong").replaceChildren(picture(song), label(song));
  $("menu").showModal();
}
$("menu").addEventListener("click", e => { if (e.target === $("menu")) $("menu").close(); });
$("menuClose").onclick = () => $("menu").close();
$("menuRemove").onclick = () => { $("menu").close(); del(menuSong); };
async function del(song) {
  if (!confirm(`¿Quitar "${song.title}" de la app? Tendrás que importarla otra vez si la quieres de vuelta.`)) return;
  await removeSong(song.id);
  for (const map of [parsed, blobs, lyrics]) map.delete(song.id);
  dropThumb(song.id);
  if (seg && seg.song.id === song.id) stop();
  await refresh();
  await rebuild();
  say(`Se quitó "${song.title}"`);
}

// ---- current song ----
function onSong(song, changed) {
  document.body.classList.add("loaded");
  for (const e of all("[data-title]")) e.textContent = song.title;
  for (const e of all("[data-artist]")) e.textContent = song.artist || "Artista desconocido";
  for (const e of all("[data-thumb]")) e.src = thumbUrl(song);
  const [h, s] = song.tint || [240, 4];
  root.style.setProperty("--h", h);
  root.style.setProperty("--s", s + "%");
  document.querySelector("meta[name=theme-color]").content = getComputedStyle(root).backgroundColor;
  if (changed || drawn !== song.id) { drawWave(song); drawWords(song); }
  mark();
  remember();
  center(view === "player" && !document.hidden);
}
function onStop() {
  document.body.classList.remove("loaded");
  open("library");
  mark();
}
matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => { if (seg) onSong(seg.song, false); });
for (const ev of ["play", "pause"]) audio.addEventListener(ev, () => {
  for (const b of all("[data-do=play]")) {
    b.querySelector("use").setAttribute("href", audio.paused ? "#i-play" : "#i-pause");
    b.setAttribute("aria-label", audio.paused ? "Reproducir" : "Pausar");
  }
});

// ---- cover carousel ----
const car = $("covers");
let carIds = "", sharp = new Map(); // id -> full-size cover URL, only around the current song
let down = false, swiped = false, settleTimer = 0;
function center(smooth) {
  if (!seg) return;
  const list = order(), ids = list.map(s => s.id).join();
  if (ids !== carIds) {
    carIds = ids;
    car.replaceChildren(...list.map(picture));
    for (const url of sharp.values()) URL.revokeObjectURL(url);
    sharp = new Map();
    smooth = false;
  }
  const i = list.findIndex(s => s.id === seg.song.id), img = car.children[i];
  if (!img) return;
  [...car.children].forEach((e, k) => e.classList.toggle("on", k === i));
  const left = img.offsetLeft - (car.clientWidth - img.offsetWidth) / 2;
  const near = Math.abs(left - car.scrollLeft) < img.offsetWidth * 1.6;
  if (!down) car.scrollTo({ left, behavior: smooth && near && !still.matches ? "smooth" : "instant" });
  sharpen(list, i);
}
// Only three full-size covers are kept; the rest show their thumbnail.
async function sharpen(list, i) {
  const keep = new Map();
  for (const k of [i, i + 1, i - 1]) if (list[k]) keep.set(list[k].id, k);
  for (const [id, url] of sharp) if (!keep.has(id)) {
    const k = list.findIndex(s => s.id === id);
    if (k >= 0) car.children[k].src = thumbUrl(list[k]);
    URL.revokeObjectURL(url);
    sharp.delete(id);
  }
  for (const [id, k] of keep) {
    const cover = !sharp.has(id) && coverBlob(list[k]);
    if (!cover) continue;
    const url = URL.createObjectURL(cover), img = car.children[k], test = new Image();
    sharp.set(id, url);
    test.src = url;
    await test.decode().then(() => { if (sharp.get(id) === url && img.isConnected) img.src = url; }, () => {});
  }
}
function settle() {
  if (!swiped || down || !seg) return;
  swiped = false;
  const mid = car.scrollLeft + car.clientWidth / 2;
  const k = [...car.children].findIndex(e => e.offsetLeft + e.offsetWidth + 8 > mid);
  const song = order()[k];
  if (!song || song.id === seg.song.id) return;
  const u = units.find(u => u.segs.some(s => s.song.id === song.id));
  load(u, u.segs.find(s => s.song.id === song.id), 0, !audio.paused);
}
const wait = () => { clearTimeout(settleTimer); settleTimer = setTimeout(settle, 130); };
car.addEventListener("touchstart", () => { down = swiped = true; }, { passive: true });
for (const ev of ["touchend", "touchcancel"]) car.addEventListener(ev, () => { down = false; wait(); }, { passive: true });
car.addEventListener("wheel", () => { swiped = true; }, { passive: true });
car.addEventListener("scroll", wait, { passive: true });
addEventListener("resize", () => center(false));

// ---- waveform ----
const BARS = 68;
let drawn = null, scrub = null; // scrub: 0..1 while a finger is on the wave
function drawWave(song) {
  drawn = song.id;
  const wave = song.wave && song.wave.length ? song.wave : null;
  for (const svg of all(".wave")) {
    const step = 340 / BARS;
    svg.innerHTML = Array.from({ length: BARS }, (_, k) => {
      const h = wave ? Math.max(wave[k] * 0.58, 3) : 6;
      return `<rect x="${(k * step + 0.8).toFixed(1)}" y="${(30 - h / 2).toFixed(1)}" width="${step - 1.6}" height="${h.toFixed(1)}" rx="1.5"/>`;
    }).join("");
  }
  onTime();
}
function onTime() {
  const d = length();
  if (!(d > 0 && isFinite(d))) return;
  const part = scrub ?? Math.min(elapsed() / d, 1), at = part * d;
  $("cur").textContent = clock(at);
  $("left").textContent = "-" + clock(d - at);
  for (const svg of all(".wave")) {
    const bars = svg.children;
    for (let k = 0; k < bars.length; k++) bars[k].classList.toggle("on", (k + 0.5) / BARS <= part);
    svg.setAttribute("aria-valuenow", Math.round(part * 100));
    svg.setAttribute("aria-valuetext", clock(at));
  }
}
for (const svg of all(".wave")) {
  const move = e => {
    const b = svg.getBoundingClientRect();
    scrub = Math.min(Math.max((e.clientX - b.left) / b.width, 0), 1);
    onTime();
  };
  svg.addEventListener("pointerdown", e => { svg.setPointerCapture(e.pointerId); move(e); });
  svg.addEventListener("pointermove", e => { if (scrub !== null) move(e); });
  svg.addEventListener("pointerup", () => { if (scrub === null) return; const to = scrub * length(); scrub = null; jump(to); });
  svg.addEventListener("pointercancel", () => { scrub = null; onTime(); });
  svg.addEventListener("keydown", e => {
    const by = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5 }[e.key];
    if (by) { e.preventDefault(); jump(elapsed() + by); }
  });
}
function onWave(song) { if (seg && seg.song.id === song.id) { seg.song.wave = song.wave; drawWave(song); } }

// ---- lyrics ----
let lines = [], line = -1, touchedAt = 0;
function drawWords(song) {
  const found = lyrics.get(song.id);
  lines = found ? found.lines : [];
  line = -1;
  $("wordsOpen").hidden = !lines.length;
  $("noWords").hidden = lines.length > 0;
  $("lines").classList.toggle("plain", !!found && !found.timed);
  $("lines").scrollTop = 0;
  $("lines").replaceChildren(...lines.map(l => {
    const li = el("li");
    if (found.timed) {
      const b = el("button", "", l.text);
      b.onclick = () => { touchedAt = 0; jump(l.at); if (audio.paused) toggle(); };
      li.append(b);
    } else li.textContent = l.text;
    return li;
  }));
  follow();
}
function follow() {
  if (view !== "words" || !seg || !lines.length || lines[0].at === null) return;
  const at = elapsed() + 0.15;
  let k = -1;
  while (k + 1 < lines.length && lines[k + 1].at <= at) k++;
  if (k === line) return;
  line = k;
  const box = $("lines");
  [...box.children].forEach((li, n) => { li.classList.toggle("now", n === k); li.classList.toggle("past", n < k); });
  // Leave the list alone for a moment after someone scrolls it by hand.
  if (Date.now() - touchedAt < 3500) return;
  const li = box.children[Math.max(k, 0)];
  box.scrollTo({ top: li.offsetTop - box.clientHeight * 0.28, behavior: still.matches || document.hidden ? "instant" : "smooth" });
}
for (const ev of ["touchmove", "wheel"]) $("lines").addEventListener(ev, () => { touchedAt = Date.now(); }, { passive: true });
setInterval(() => { if (view === "words" && !document.hidden) follow(); }, 100);

// ---- start ----
async function refresh() {
  songs = await loadSongs();
  sortSongs();
  render();
}
open("library");
refresh().then(async () => {
  if (!songs.length) return;
  say("Preparando la música…");
  await rebuild();
  resume();
  say(summary());
  analyse();
}, err => say(`No se pudo abrir el almacenamiento: ${err.message}`));
if ("serviceWorker" in navigator && navigator.serviceWorker.controller)
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (!seg) location.reload(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(err => say(`Sin modo offline: ${err.message}`));
