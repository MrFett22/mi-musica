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
  if (name === "library") { renderRecent(); if (tab === "lists") renderLists(); }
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
  queue: () => { open("library"); if (source) showList(source); else showTab("songs"); },
  player: () => open("player"), words: () => open("words"), library: () => open("library"),
  search: () => {
    const show = $("find").hidden;
    $("find").hidden = !show;
    if (show) $("search").focus(); else { $("search").value = ""; filter(); }
  }
};
// Without a touch listener, iOS never shows :active, so buttons would not react to the finger.
document.addEventListener("touchstart", () => {}, { passive: true });
document.addEventListener("click", e => {
  const b = e.target.closest("[data-do]");
  if (b) ACTIONS[b.dataset.do]();
});
addEventListener("keydown", e => {
  if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
  if (view !== "library") open(view === "words" ? "player" : "library");
  else if (tab === "detail") showTab("lists");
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
const searchText = song => plain(`${song.title} ${song.artist} ${song.album || ""}`);
const matches = (li, text) => plain(text).split(/\s+/).filter(Boolean).every(w => li.dataset.text.includes(w));
function songRow(song, list) {
  const li = el("li"), b = el("button", "song"), more = el("button", "more");
  li.dataset.id = song.id;
  b.append(picture(song), label(song));
  b.onclick = () => playFrom(list ? list.id : null, song);
  more.innerHTML = '<svg class="ic"><use href="#i-more"/></svg>';
  more.setAttribute("aria-label", `Opciones de ${song.title}`);
  more.onclick = () => showMenu(song, list);
  li.append(b, more);
  return li;
}
function render() {
  $("empty").hidden = songs.length > 0;
  $("mix").hidden = songs.length < 2;
  rows.clear();
  $("list").replaceChildren(...songs.map(song => {
    const li = songRow(song);
    li.dataset.text = searchText(song);
    rows.set(song.id, li);
    return li;
  }));
  if (tab === "detail") renderDetail(); else showTab(tab);
  renderRecent();
  mark();
  filter();
}
function mark() {
  for (const b of all("[data-do=shuffle]")) b.setAttribute("aria-pressed", shuffle);
  for (const li of all("#list li.active, #detailList li.active")) li.classList.remove("active");
  if (seg) for (const li of all(`#list li[data-id="${seg.song.id}"], #detailList li[data-id="${seg.song.id}"]`)) li.classList.add("active");
}
function filter() {
  const text = $("search").value;
  let found = 0;
  for (const li of rows.values()) {
    li.hidden = !matches(li, text);
    if (!li.hidden) found++;
  }
  $("none").hidden = found > 0 || !songs.length;
  $("recent").classList.toggle("off", text.trim() !== "");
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
  const list = recentIds().map(byId).filter(Boolean);
  $("recent").hidden = list.length < 3;
  $("recentRow").replaceChildren(...list.map(song => {
    const b = el("button");
    b.append(picture(song), label(song));
    b.onclick = () => playFrom(null, song);
    return b;
  }));
}

// ---- song menu ----
let menuSong = null, menuList = null;
function showMenu(song, list) {
  menuSong = song;
  menuList = list;
  $("menuLike").textContent = listOf(LIKES).songs.includes(song.id) ? "Quitar de Me gusta" : "Me gusta";
  $("menuOut").hidden = !list || list.id === LIKES;
  $("menuSong").replaceChildren(picture(song), label(song));
  $("menu").showModal();
}
$("menuLike").onclick = () => { $("menu").close(); toggleIn(listOf(LIKES), menuSong); };
$("menuAdd").onclick = () => { $("menu").close(); chooseLists(menuSong); };
$("menuOut").onclick = () => { $("menu").close(); toggleIn(menuList, menuSong); };
$("menuRemove").onclick = () => { $("menu").close(); del(menuSong); };
async function del(song) {
  if (!confirm(`¿Quitar "${song.title}" de la app? Tendrás que importarla otra vez si la quieres de vuelta.`)) return;
  await removeSong(song.id);
  for (const map of [parsed, blobs, lyrics]) map.delete(song.id);
  dropThumb(song.id);
  forget(song.id);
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
  markLiked();
  showSource();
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
  document.body.classList.toggle("playing", !audio.paused);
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
  $("mini").style.setProperty("--p", part.toFixed(4));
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
// Lyrics are read from the file only when the song is shown.
async function loadWords(song) {
  try {
    const { tags } = await Mp4.read(blobs.get(song.id) || await audioBlob(song));
    lyrics.set(song.id, readLyrics(tags.lyrics));
  } catch { lyrics.set(song.id, null); }
  if (seg && seg.song.id === song.id) drawWords(song);
}
function drawWords(song) {
  if (!lyrics.has(song.id)) { lyrics.set(song.id, undefined); loadWords(song); }
  const found = lyrics.get(song.id);
  lines = found ? found.lines : [];
  line = -1;
  $("wordsOpen").hidden = !lines.length;
  $("noWords").hidden = lines.length > 0 || found === undefined;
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

// ---- queue: swipe a song to the right ----
let toastTimer = 0;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), 1800);
}
function addToQueue(song) {
  const done = enqueue(song);
  if (done === "queued") toast(`A la cola: ${song.title}`);
  else if (done === "playing") toast("Ya está sonando");
}
$("menuQueue").onclick = () => { $("menu").close(); addToQueue(menuSong); };
const SWIPE = 84; // px to the right that add the song
let swipe = null, swallow = false;
document.addEventListener("pointerdown", e => {
  const li = e.target.closest("#list li, #detailList li");
  if (!li || !li.querySelector(".song") || li.querySelector(".grip") || e.button) return;
  swipe = { li, id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, on: false };
}, { passive: true });
document.addEventListener("pointermove", e => {
  if (!swipe || e.pointerId !== swipe.id) return;
  const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
  if (!swipe.on) {
    if (Math.abs(dy) > 12) { swipe = null; return; } // scrolling
    if (dx < 12 || dx < Math.abs(dy) * 1.5) return;
    swipe.on = true;
    swipe.li.classList.remove("back");
    swipe.li.classList.add("swiping");
  }
  // Past the mark it gets heavier, so it is felt.
  swipe.dx = Math.max(0, dx < SWIPE ? dx : SWIPE + (dx - SWIPE) * 0.35);
  swipe.li.style.setProperty("--x", swipe.dx + "px");
  swipe.li.style.setProperty("--o", Math.min(swipe.dx / SWIPE, 1));
  swipe.li.classList.toggle("ready", swipe.dx >= SWIPE);
});
function endSwipe(e, cancel) {
  if (!swipe || e.pointerId !== swipe.id) return;
  const { li, dx, on } = swipe;
  swipe = null;
  if (!on) return;
  swallow = true;
  setTimeout(() => { swallow = false; }, 400);
  li.classList.remove("swiping", "ready");
  li.classList.add("back");
  li.style.setProperty("--x", "0px");
  li.style.setProperty("--o", 0);
  setTimeout(() => li.classList.remove("back"), 350);
  if (!cancel && dx >= SWIPE) { const song = byId(+li.dataset.id) || byId(li.dataset.id); if (song) addToQueue(song); }
}
document.addEventListener("pointerup", e => endSwipe(e, false));
document.addEventListener("pointercancel", e => endSwipe(e, true));
// A swipe must not also play the song or open its menu.
document.addEventListener("click", e => { if (swallow && e.target.closest(".rows li")) { e.stopPropagation(); e.preventDefault(); swallow = false; } }, true);

// ---- glow ----
// The background swells with the bass of the song playing. Songs not measured
// yet just breathe slowly.
const glows = all(".glow");
let glowLevel = 0, glowShown = -1;
function glowFrame(t) {
  requestAnimationFrame(glowFrame);
  let goal = 0;
  if (seg && !audio.paused && !still.matches) {
    const p = seg.song.pulse;
    if (p && p.length) {
      const x = elapsed() * PULSE, i = Math.floor(x), f = x - i;
      goal = ((p[i] || 0) * (1 - f) + (p[i + 1] || 0) * f) / 255;
    } else goal = 0.3 + 0.2 * Math.sin(t / 900);
  }
  // Quick to rise, slower to fall, like a speaker cone.
  glowLevel += (goal - glowLevel) * (goal > glowLevel ? 0.55 : 0.12);
  const shown = Math.round(glowLevel * 200);
  if (shown === glowShown) return;
  glowShown = shown;
  const k = shown / 200, box = view === "library" ? glows[0] : view === "player" ? glows[1] : glows[2];
  box.style.opacity = (0.3 + 0.7 * k).toFixed(3);
  box.style.transform = `scale(${(1 + 0.22 * k).toFixed(3)})`;
}
requestAnimationFrame(glowFrame);

// ---- start ----
async function refresh() {
  // Songs already in memory keep their object: the queue points to it.
  const known = new Map(songs.map(s => [s.id, s]));
  songs = (await loadSongs()).map(s => known.get(s.id) || s);
  sortSongs();
  render();
}
open("library");
// The first rows slide in once, when the app opens.
document.body.classList.add("intro");
setTimeout(() => document.body.classList.remove("intro"), 1200);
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
