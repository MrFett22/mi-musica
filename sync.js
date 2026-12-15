"use strict";
// Brings new songs from the PC over the home wifi. The PC runs servidor.py,
// which serves its download folder over HTTPS (its own certificate, installed
// once on the phone) and only to someone with the key in the pairing code.
let pc = null; // { hosts: [address or name], port, key, name, auto }
try { pc = JSON.parse(localStorage.getItem("pc")); } catch {}
const savePc = () => pc ? localStorage.setItem("pc", JSON.stringify(pc)) : localStorage.removeItem("pc");
// Files already brought or already here: a song removed from the app is not brought back.
let seen = null;
try { seen = new Set(JSON.parse(localStorage.getItem("pcSeen"))); } catch {}
const saveSeen = () => localStorage.setItem("pcSeen", JSON.stringify([...seen]));
const fileKey = (name, size) => `${name.normalize("NFC")}|${size}`;
let syncing = false, lastSync = 0, later = false;

// MIMUSICA:192.168.1.20,mipc.local:47801:clave
function readCode(text) {
  const m = text.trim().match(/^MIMUSICA:([\w.,:-]+?):(\d{2,5}):([\w-]{16,})$/i);
  return m && { hosts: m[1].split(",").filter(Boolean), port: +m[2], key: m[3], name: "", auto: true };
}

async function ask(host, path, ms) {
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), ms);
  try {
    const r = await fetch(`https://${host}:${pc.port}${path}`, { headers: { "X-Clave": pc.key }, signal: stop.signal, cache: "no-store" });
    if (r.status === 401) throw Object.assign(new Error("La PC no aceptó la clave. Pide un código nuevo."), { final: true });
    if (!r.ok) throw new Error(`La PC respondió ${r.status}`);
    return r;
  } finally { clearTimeout(timer); }
}
// Tries each known address; the PC answers with its current ones.
async function findPc() {
  for (const host of pc.hosts) {
    try {
      const info = await (await ask(host, "/hola", 4000)).json();
      pc.hosts = [...new Set([host, ...info.direcciones, info.nombre])];
      pc.name = info.pc;
      savePc();
      return host;
    } catch (err) { if (err.final) throw err; }
  }
  return null;
}
const NOT_FOUND = "No encontré tu PC. Revisa que esté prendida, que estés en la misma wifi y que el certificado esté activado en el iPhone.";

async function syncPc(manual) {
  if (!pc || syncing) return;
  syncing = true;
  lastSync = Date.now();
  const tell = text => { if (manual) say(text); showPc(text); };
  let added = 0;
  const failed = [];
  try {
    tell("Buscando tu PC…");
    const host = await findPc();
    if (!host) { if (manual) tell(NOT_FOUND); else showPc(NOT_FOUND); return; }
    const files = await (await ask(host, "/canciones", 15000)).json();
    // Straight from storage: the list on screen may not be loaded yet.
    const here = new Set((await loadSongs()).map(s => fileKey(s.name, s.size)));
    if (!seen) seen = new Set();
    const fresh = [];
    for (const f of files) {
      const k = fileKey(f.name, f.size);
      if (here.has(k)) seen.add(k);
      else if (!seen.has(k)) fresh.push(f);
    }
    saveSeen();
    fresh.sort((a, b) => a.mtime - b.mtime);
    for (const [i, f] of fresh.entries()) {
      const text = `Bajando de tu PC ${i + 1} de ${fresh.length}…`;
      say(text); showPc(text);
      try {
        const data = await (await ask(host, `/cancion?n=${encodeURIComponent(f.name)}`, 300000)).blob();
        if (data.size !== f.size) throw new Error("llegó incompleta");
        const meta = describe({ name: f.name, size: f.size, type: "" });
        if (!meta.type.startsWith("audio/")) throw new Error("no es audio");
        await saveSong(meta, new Blob([data], { type: meta.type }));
        seen.add(fileKey(f.name, f.size));
        saveSeen();
        added++;
      } catch (err) {
        if (err.final) throw err;
        failed.push(`${f.name} (${err && err.name === "QuotaExceededError" ? "sin espacio" : err.name === "AbortError" ? "tardó demasiado" : err.message})`);
      }
    }
    const done = added ? `${added === 1 ? "1 canción nueva" : `${added} canciones nuevas`} de tu PC` : "Ya tienes todas las canciones de tu PC";
    const text = done + (failed.length ? `. No se pudo: ${failed.join(", ")}` : "");
    if (added || failed.length || manual) say(text);
    else if ($("status").textContent.startsWith("Bajando")) say(summary());
    showPc(text);
  } catch (err) {
    const text = err.final ? err.message : `Se cortó la conexión con tu PC (${err.message}).`;
    if (manual || added) say(text);
    showPc(text);
  } finally {
    syncing = false;
    if (added) await brought();
  }
}
// New songs show up at once. The queue is rebuilt now if nothing is playing,
// or at the next pause, so the song that plays is not cut.
async function brought() {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await refresh();
  if (seg && !audio.paused) {
    later = true;
    building = building.then(() => prepare([...songs])).catch(() => {});
  } else await rebuild();
  analyse();
}
audio.addEventListener("pause", () => { if (later) { later = false; rebuild(); } });

// ---- screen ----
function showPc(text) {
  if (text != null) $("pcState").dataset.text = text;
  const linked = !!pc;
  $("pcForm").hidden = linked;
  $("pcLinked").hidden = !linked;
  $("pcNow").disabled = syncing;
  $("pcAuto").checked = !!(pc && pc.auto);
  $("pcState").textContent = linked
    ? $("pcState").dataset.text || `Conectada a ${pc.name || "tu PC"}.`
    : "Abre en Safari la página de tu PC para instalar el certificado y luego pega aquí el código que te dio Claude.";
}
$("pc").onclick = () => {
  $("pcCode").value = "";
  showPc();
  $("pcDialog").showModal();
  if (!pc) $("pcCode").focus();
};
$("pcForm").addEventListener("submit", async e => {
  e.preventDefault();
  const code = readCode($("pcCode").value);
  if (!code) { $("pcState").textContent = "Ese código no se ve bien. Cópialo completo, empieza con MIMUSICA:"; return $("pcCode").focus(); }
  pc = code;
  savePc();
  $("pcState").dataset.text = "";
  showPc();
  await syncPc(true);
});
$("pcNow").onclick = () => syncPc(true);
$("pcAuto").onchange = e => { pc.auto = e.target.checked; savePc(); };
$("pcForget").onclick = () => {
  if (!confirm("¿Desconectar tu PC? Las canciones que ya bajaste se quedan.")) return;
  pc = null;
  savePc();
  $("pcState").dataset.text = "";
  showPc();
};

// On its own when the app opens or comes back, at most once a minute.
function autoSync() {
  if (pc && pc.auto && !document.hidden && Date.now() - lastSync > 60000) syncPc(false);
}
document.addEventListener("visibilitychange", autoSync);
setTimeout(autoSync, 2500);
