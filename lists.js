"use strict";
// Playlists: the "Listas" tab, one list's page and the dialogs to edit them.
// The data (lists, LIKES, source) lives in app.js.
const many = n => `${n} ${n === 1 ? "canción" : "canciones"}`;
const icon = name => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;

// ---- changes ----
let syncTimer = 0;
function changed(list) {
  saveLists();
  renderLists();
  if (shown === list.id) renderDetail();
  if (seg) markLiked();
  // The queue is one joined file, so editing the list that is playing means
  // joining it again. Wait for a pause in the editing to do it only once.
  if (source === list.id) { clearTimeout(syncTimer); syncTimer = setTimeout(() => rebuild(), 1200); }
}
function toggleIn(list, song) {
  const at = list.songs.indexOf(song.id);
  if (at >= 0) list.songs.splice(at, 1);
  else if (list.id === LIKES) list.songs.unshift(song.id);
  else list.songs.push(song.id);
  changed(list);
  return at < 0;
}
function forget(id) { // the song was removed from the app
  for (const l of lists) l.songs = l.songs.filter(x => x !== id);
  saveLists();
}
function removeList(list) {
  if (!confirm(`¿Borrar la lista "${list.name}"? Las canciones se quedan en la app.`)) return;
  lists = lists.filter(l => l !== list);
  saveLists();
  if (source === list.id) { source = null; rebuild(); }
  showTab("lists");
  if (seg) showSource();
}

// ---- tabs ----
let tab = "songs", shown = null; // shown: id of the list whose page is open
function showTab(name) {
  tab = name;
  if (name !== "detail") { shown = null; arranging = false; }
  $("top").hidden = name === "detail";
  $("songsPane").hidden = name !== "songs";
  $("listsPane").hidden = name !== "lists";
  $("detail").hidden = name !== "detail";
  $("tabSongs").setAttribute("aria-pressed", name === "songs");
  $("tabLists").setAttribute("aria-pressed", name === "lists");
  $("openSearch").hidden = name !== "songs" || songs.length < 2;
  $("import").hidden = name !== "songs";
  if (name !== "songs" && !$("find").hidden) { $("find").hidden = true; $("search").value = ""; filter(); }
  if (name === "lists") renderLists();
}
function showList(id) {
  shown = id;
  arranging = false;
  showTab("detail");
  renderDetail();
  $("detail").scrollTop = 0;
}
$("tabSongs").onclick = () => showTab("songs");
$("tabLists").onclick = () => showTab("lists");
$("back").onclick = () => showTab("lists");

function collage(list) {
  const box = el("span", "collage");
  if (list.id === LIKES) { box.classList.add("heart"); box.innerHTML = icon("heart-on"); return box; }
  const seen = new Set(), pick = [];
  for (const song of songsOf(list)) {
    const key = song.album || song.id;
    if (song.thumb && !seen.has(key)) { seen.add(key); pick.push(song); }
    if (pick.length === 4) break;
  }
  if (!pick.length) box.innerHTML = icon("list");
  if (pick.length === 4) box.classList.add("four");
  box.append(...(pick.length === 4 ? pick : pick.slice(0, 1)).map(picture));
  return box;
}
function listLabel(list) {
  const text = el("span", "label");
  text.append(el("strong", "", list.name), el("small", "", many(list.songs.length)));
  return text;
}
function renderLists() {
  $("lists").replaceChildren(...lists.map(list => {
    const li = el("li"), b = el("button", "song");
    b.append(collage(list), listLabel(list));
    b.onclick = () => showList(list.id);
    li.classList.toggle("active", !!seg && source === list.id);
    li.append(b);
    return li;
  }));
}
$("newList").onclick = () => askName("Nueva lista", "", name => {
  const list = createList(name);
  showList(list.id);
  if (songs.length) pickSongs(list);
});

// ---- one list ----
let arranging = false;
function renderDetail() {
  const list = listOf(shown);
  if (!list) return showTab("lists");
  const mine = songsOf(list), time = mine.reduce((n, s) => n + (s.seconds || parsed.get(s.id)?.seconds || 0), 0);
  $("detailCover").replaceChildren(collage(list));
  $("detailName").textContent = list.name;
  const min = Math.round(time / 60);
  $("detailInfo").textContent = many(mine.length) + (min ? ` · ${min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`}` : "");
  $("listMore").hidden = list.id === LIKES;
  $("detailPlay").hidden = !mine.length;
  if (mine.length < 2) arranging = false;
  $("arrange").hidden = mine.length < 2;
  $("arrange").textContent = arranging ? "Listo" : "Ordenar";
  $("detailEmpty").hidden = mine.length > 0;
  $("detailEmpty").textContent = list.id === LIKES ? "Toca el corazón en el reproductor y la canción aparecerá aquí." : "Esta lista está vacía.";
  $("detailList").replaceChildren(...mine.map(song => arranging ? arrangeRow(list, song) : songRow(song, list)));
  mark();
}
function arrangeRow(list, song) {
  const li = el("li", "arrange"), out = el("button", "out"), grip = el("button", "grip"), text = el("div", "song");
  li.dataset.id = song.id;
  out.innerHTML = icon("minus");
  out.setAttribute("aria-label", `Quitar ${song.title} de la lista`);
  out.onclick = () => toggleIn(list, song);
  text.append(picture(song), label(song));
  grip.innerHTML = icon("grip");
  grip.setAttribute("aria-label", `Mover ${song.title}`);
  grip.onpointerdown = e => drag(e, grip, li, list);
  grip.onkeydown = e => {
    const by = { ArrowUp: -1, ArrowDown: 1 }[e.key], to = by && (by < 0 ? li.previousElementSibling : li.nextElementSibling);
    if (!to) return;
    e.preventDefault();
    if (by < 0) to.before(li); else to.after(li);
    grip.focus();
    saveOrder(list);
  };
  li.append(out, text, grip);
  return li;
}
function saveOrder(list) {
  const ids = [...$("detailList").children].map(li => +li.dataset.id);
  if (ids.join() === list.songs.join()) return;
  list.songs = ids;
  saveLists();
  $("detailCover").replaceChildren(collage(list));
  if (source === list.id) { clearTimeout(syncTimer); syncTimer = setTimeout(() => rebuild(), 1200); }
}
// The neighbours are the ones moved in the page: moving the row under the
// finger would make the browser drop the drag.
function drag(e, grip, li, list) {
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  const box = $("detail"), grab = e.clientY - li.getBoundingClientRect().top;
  let y = e.clientY, going = true;
  li.classList.add("drag");
  const place = () => {
    if (!going) return;
    const edge = box.getBoundingClientRect();
    if (y < edge.top + 80) box.scrollTop -= 7;
    else if (y > edge.bottom - 150) box.scrollTop += 7;
    li.style.transform = "";
    for (;;) {
      const by = y - grab - li.getBoundingClientRect().top, half = li.offsetHeight / 2;
      const up = li.previousElementSibling, down = li.nextElementSibling;
      if (up && by < -half) li.after(up);
      else if (down && by > half) li.before(down);
      else { li.style.transform = `translateY(${by}px)`; break; }
    }
    requestAnimationFrame(place);
  };
  grip.onpointermove = e => { y = e.clientY; };
  grip.onpointerup = grip.onpointercancel = () => {
    going = false;
    grip.onpointermove = grip.onpointerup = grip.onpointercancel = null;
    li.classList.remove("drag");
    li.style.transform = "";
    saveOrder(list);
  };
  place();
}
$("arrange").onclick = () => { arranging = !arranging; renderDetail(); };
$("addSongs").onclick = () => pickSongs(listOf(shown));
$("playList").onclick = () => start(false);
$("mixList").onclick = () => start(true);
function start(mixed) {
  const mine = songsOf(listOf(shown));
  setShuffle(mixed);
  playFrom(shown, mine[mixed ? Math.floor(Math.random() * mine.length) : 0], true);
}

// ---- dialogs ----
for (const d of document.querySelectorAll("dialog")) d.addEventListener("click", e => {
  if (e.target === d || e.target.closest("[data-close]")) d.close();
});
$("listMore").onclick = () => {
  const list = listOf(shown);
  $("listMenuName").replaceChildren(collage(list), listLabel(list));
  $("listMenu").showModal();
};
$("renameList").onclick = () => {
  const list = listOf(shown);
  $("listMenu").close();
  askName("Cambiar nombre", list.name, name => { list.name = name; changed(list); if (seg) showSource(); });
};
$("removeList").onclick = () => { $("listMenu").close(); removeList(listOf(shown)); };

let named = null;
function askName(title, value, done) {
  named = done;
  $("nameTitle").textContent = title;
  $("nameInput").value = value;
  $("nameDialog").showModal();
  $("nameInput").focus();
  $("nameInput").select();
}
$("nameForm").addEventListener("submit", e => {
  e.preventDefault();
  const name = $("nameInput").value.trim();
  if (!name) return $("nameInput").focus();
  $("nameDialog").close();
  named(name);
});

// A row that can be ticked; used to choose lists for a song and songs for a list.
function tickRow(pic, text, on, flip) {
  const li = el("li"), b = el("button", "song tick"), box = el("span", "box");
  box.innerHTML = icon("check");
  b.append(pic, text, box);
  b.setAttribute("aria-pressed", on);
  b.onclick = () => b.setAttribute("aria-pressed", flip());
  li.append(b);
  return li;
}
function chooseLists(song) {
  $("chooseTitle").textContent = `Agregar "${song.title}" a…`;
  $("chooseList").replaceChildren(...lists.map(list => {
    const text = listLabel(list);
    return tickRow(collage(list), text, list.songs.includes(song.id), () => {
      const on = toggleIn(list, song);
      text.lastChild.textContent = many(list.songs.length);
      return on;
    });
  }));
  $("chooseNew").onclick = () => askName("Nueva lista", "", name => { toggleIn(createList(name), song); chooseLists(song); });
  if (!$("choose").open) $("choose").showModal();
}
function pickSongs(list) {
  $("pickTitle").textContent = list.name;
  $("pickSearch").value = "";
  const count = () => { $("pickCount").textContent = many(list.songs.length); };
  $("pickList").replaceChildren(...songs.map(song => {
    const li = tickRow(picture(song), label(song), list.songs.includes(song.id), () => { const on = toggleIn(list, song); count(); return on; });
    li.dataset.text = searchText(song);
    return li;
  }));
  count();
  $("pick").showModal();
  $("pickList").scrollTop = 0;
}
$("pickSearch").addEventListener("input", () => {
  for (const li of $("pickList").children) li.hidden = !matches(li, $("pickSearch").value);
});
$("pickSearch").addEventListener("keydown", e => { if (e.key === "Enter") e.target.blur(); });

// ---- player ----
function markLiked() {
  const on = listOf(LIKES).songs.includes(seg.song.id);
  $("like").setAttribute("aria-pressed", on);
  $("like").querySelector("use").setAttribute("href", on ? "#i-heart-on" : "#i-heart");
}
$("like").onclick = () => { if (seg) toggleIn(listOf(LIKES), seg.song); };
$("songMore").onclick = () => { if (seg) showMenu(seg.song); };
function showSource() { $("from").textContent = source ? listOf(source).name : "Todas las canciones"; }
