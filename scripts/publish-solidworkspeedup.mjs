#!/usr/bin/env node
// Puts the "CADoc for SOLIDWORKS" how-to guide (the add-in was called "Chillout" before 2026-12-16) where the discovery server serves it, behind a password:
//
//   https://discovery.chilloutgamestudio.com/solidworkspeedupplugin/
//
// The guide is made in another repo (December/PCDoctor/tutorial: index.html + shots/*.jpg + video/*.mp4). Its
// pictures show a client's machine design, so nothing readable is published: the page and every picture and
// video are encrypted (AES-256-GCM, key from the password with PBKDF2-SHA256) and only a small password page is
// plain. The browser decrypts after the password is typed, so the files on the server (and in Cloudflare's
// cache) are useless without it. The server needs no change: the folder is served by the static fallback.
//
// The add-in itself is a plain download next to it (no client data inside; the pack builder refuses a pack with a
// client name): every dated "CADoc-add-in-setup-<date>.exe" and "CADoc add-in <date>.zip" of December/PCDoctor/dist
// (and the older "Chillout-..." builds) go to /solidworkspeedupplugin/download/ (a zip as CADoc-add-in-<date>.zip), so the guide and the offline
// handover document can link to them directly.
//
// Password: signaling/solidworkspeedup-runtime/password.txt (made once, random; not in git). Change it by editing
// that file (or deleting it for a new random one) and running this again. The salt next to it stays, so a
// browser that already unlocked keeps working until the password changes.
//
// Copied in (same pattern as /cashewdemo):
//   - at every start of the discovery server (scripts/Start-DiscoveryPublic.ps1);
//   - after every client build (npm run discovery:build empties signaling/static);
//   - on npm run solidworkspeedup:publish
//
// Usage: node scripts/publish-solidworkspeedup.mjs [tutorial folder]
//   The source is the argument, else SOLIDWORKSSPEEDUP_SOURCE, else the path below.
// Re-encrypts only when the guide or the password changed (stamp file). Builds into a new folder and swaps it in,
// so a power cut never leaves half a guide served. It never fails its caller.

import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE = "H:/Works/ChilloutGames/2026/December/PCDoctor/tutorial";
const ROUTE = "solidworkspeedupplugin";
const ITERATIONS = 310000;

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const staticDir = path.join(repo, "signaling", "static");
const dest = path.join(staticDir, ROUTE);
const runtime = path.join(repo, "signaling", "solidworkspeedup-runtime");
const source = path.resolve(process.argv[2] || process.env.SOLIDWORKSSPEEDUP_SOURCE || DEFAULT_SOURCE);

// plain downloads: [file in PCDoctor/dist, name on the site]
function downloads() {
  const dist = path.resolve(process.env.SOLIDWORKSSPEEDUP_DIST || path.join(source, "..", "dist"));
  const out = [];
  if (!existsSync(dist)) return out;
  const names = readdirSync(dist).sort();
  // every dated build stays downloadable, so links in documents already sent keep working; pages link the newest
  for (const n of names) {
    if (/^(CADoc|Chillout)-add-in-setup-\d{4}-\d{2}-\d{2}[a-z]?\.exe$/.test(n)) out.push([path.join(dist, n), n]);
    else if (/^(CADoc|Chillout) add-in \d{4}-\d{2}-\d{2}[a-z]?\.zip$/.test(n)) out.push([path.join(dist, n), n.replace(/ /g, "-")]);
  }
  // the source for Claude on a client PC (PCDoctor tools/Make-SourcePack.ps1): AES-256 encrypted because the repository
  // holds client data; the password is never stored here or on the site. Only the newest pack is served (about 54 MB each).
  const packs = names.filter((n) => /^CADoc-source-\d{4}-\d{2}-\d{2}[a-z]?\.cdsrc$/.test(n));
  if (packs.length) out.push([path.join(dist, packs[packs.length - 1]), packs[packs.length - 1]]);
  return out;
}

const MIME = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".mp4": "video/mp4", ".webm": "video/webm" };

function say(message) {
  console.log(`[solidworkspeedup] ${message}`);
  try {
    const logs = path.join(repo, ".logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, "solidworkspeedup.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // a log that cannot be written stops nothing
  }
}

function secret(name, make) {
  const file = path.join(runtime, name);
  if (existsSync(file)) {
    const v = readFileSync(file, "utf8").trim();
    if (v) return v;
  }
  mkdirSync(runtime, { recursive: true });
  const v = make();
  writeFileSync(file, `${v}\n`);
  return v;
}

function newPassword() {
  // 4 groups of 4 from an alphabet without look-alikes (about 77 bits)
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = randomBytes(16);
  let s = "";
  for (let i = 0; i < 16; i += 1) s += abc[b[i] % abc.length] + (i % 4 === 3 && i < 15 ? "-" : "");
  return s;
}

function encrypt(key, plain) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()]);
}

const LOADER = `<script>
(function(){
  var key = window.__swk, cache = {};
  function get(spec){
    if (!cache[spec]) cache[spec] = (async function(){
      var p = spec.split("|"), r = await fetch(p[0]);
      if (!r.ok) throw new Error(r.status);
      var b = new Uint8Array(await r.arrayBuffer());
      var plain = await crypto.subtle.decrypt({name: "AES-GCM", iv: b.subarray(0, 12)}, key, b.subarray(12));
      return URL.createObjectURL(new Blob([plain], {type: p[1]}));
    })();
    return cache[spec];
  }
  function put(elm, attr, spec){ get(spec).then(function(u){ elm.setAttribute(attr, u); }, function(){ if (attr === "src") { var f = elm.closest("figure"); if (f) f.style.display = "none"; } }); }
  document.querySelectorAll("[data-enc-poster]").forEach(function(v){ put(v, "poster", v.getAttribute("data-enc-poster")); });
  document.querySelectorAll("img[data-enc-src]").forEach(function(i){ put(i, "src", i.getAttribute("data-enc-src")); });
  var vids = document.querySelectorAll("video[data-enc-src]");
  function load(v){ if (!v.__swl) { v.__swl = 1; put(v, "src", v.getAttribute("data-enc-src")); } }
  if ("IntersectionObserver" in window) {
    var io = new IntersectionObserver(function(es){ es.forEach(function(e){ if (e.isIntersecting) { load(e.target); io.unobserve(e.target); } }); }, {rootMargin: "800px"});
    vids.forEach(function(v){ io.observe(v); });
  } else vids.forEach(load);
})();
</script>`;

function shell(salt, pageFile) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>CADoc for SOLIDWORKS - guide</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f8;color:#1c2328;font:16px/1.5 "Segoe UI",system-ui,-apple-system,sans-serif}
.card{background:#fff;border-radius:14px;box-shadow:0 1px 2px rgba(0,0,0,.05),0 6px 24px rgba(16,24,40,.06);padding:32px;width:min(380px,90vw)}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 20px;color:#5d6b75;font-size:14px}
input{width:100%;box-sizing:border-box;font:inherit;padding:10px 12px;border:1px solid #e2e6e9;border-radius:8px}
input:focus{outline:2px solid #3349ff;border-color:transparent}
button{margin-top:12px;width:100%;font:inherit;font-weight:600;padding:10px;border:0;border-radius:8px;background:#3349ff;color:#fff;cursor:pointer}
button:disabled{opacity:.6;cursor:default}#msg{min-height:20px;margin-top:10px;font-size:14px;color:#b3261e}
</style>
</head>
<body>
<form class="card" id="f">
<h1>CADoc for SOLIDWORKS</h1>
<p>Step-by-step guide. Enter the password you were given.</p>
<input id="pw" type="password" autocomplete="current-password" placeholder="Password" autofocus>
<button id="go">Open the guide</button>
<div id="msg"></div>
</form>
<script>
(function(){
  var SALT = "${salt}", ITER = ${ITERATIONS}, PAGE = "${pageFile}";
  var f = document.getElementById("f"), pw = document.getElementById("pw"), go = document.getElementById("go"), msg = document.getElementById("msg");
  function b64(s){ return Uint8Array.from(atob(s), function(c){ return c.charCodeAt(0); }); }
  async function open(key){
    var r = await fetch(PAGE);
    if (!r.ok) throw new Error("page " + r.status);
    var b = new Uint8Array(await r.arrayBuffer());
    var html = new TextDecoder().decode(await crypto.subtle.decrypt({name: "AES-GCM", iv: b.subarray(0, 12)}, key, b.subarray(12)));
    window.__swk = key;
    document.open(); document.write(html); document.close();
  }
  async function fromSaved(){
    var raw = sessionStorage.getItem("swk-" + SALT);
    if (!raw) return;
    try { await open(await crypto.subtle.importKey("raw", b64(raw), "AES-GCM", true, ["decrypt"])); }
    catch (e) { sessionStorage.removeItem("swk-" + SALT); }
  }
  if (!window.crypto || !crypto.subtle) { msg.textContent = "This browser cannot open the guide (needs HTTPS and a current browser)."; go.disabled = true; return; }
  f.addEventListener("submit", async function(e){
    e.preventDefault(); go.disabled = true; msg.textContent = ""; go.textContent = "Opening...";
    try {
      var base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw.value.trim()), "PBKDF2", false, ["deriveKey"]);
      var key = await crypto.subtle.deriveKey({name: "PBKDF2", salt: b64(SALT), iterations: ITER, hash: "SHA-256"}, base, {name: "AES-GCM", length: 256}, true, ["decrypt"]);
      await open(key);
      try { var raw = new Uint8Array(await crypto.subtle.exportKey("raw", key)); sessionStorage.setItem("swk-" + SALT, btoa(String.fromCharCode.apply(null, raw))); } catch (x) {}
    } catch (err) {
      msg.textContent = (err && err.name === "OperationError") ? "Wrong password." : "Could not open the guide. Try again.";
      go.disabled = false; go.textContent = "Open the guide";
    }
  });
  fromSaved();
})();
</script>
</body>
</html>
`;
}

try {
  const indexPath = path.join(source, "index.html");
  if (!existsSync(indexPath)) {
    say(`no guide at ${source}; ${existsSync(path.join(dest, "index.html")) ? "still serving the last copy" : `nothing is served at /${ROUTE}`}`);
  } else {
    const password = secret("password.txt", newPassword);
    const salt = secret("salt.txt", () => randomBytes(16).toString("base64"));
    let html = readFileSync(indexPath, "utf8");

    // every local picture/video the page uses (src= and poster=), as long as the file exists
    const refs = new Set();
    for (const m of html.matchAll(/\b(?:src|poster)="([^"#?:]+\.(?:jpe?g|png|webp|gif|mp4|webm))"/gi)) {
      if (existsSync(path.join(source, m[1]))) refs.add(m[1]);
    }
    const stampHash = createHash("sha256").update(`${password}\n${salt}\n${ITERATIONS}\n`).update(readFileSync(new URL(import.meta.url)));
    for (const f of ["index.html", ...[...refs].sort()]) {
      const s = statSync(path.join(source, f));
      stampHash.update(`${f}|${s.size}|${Math.round(s.mtimeMs)}\n`);
    }
    const dl = downloads();
    for (const [from, name] of dl) {
      const s = statSync(from);
      stampHash.update(`download|${name}|${s.size}|${Math.round(s.mtimeMs)}\n`);
    }
    const stamp = stampHash.digest("hex");
    const stampFile = path.join(dest, ".stamp");
    if (existsSync(stampFile) && readFileSync(stampFile, "utf8").trim() === stamp && existsSync(path.join(dest, "index.html"))) {
      say(`serving the guide at /${ROUTE}: unchanged (${refs.size} pictures and videos)`);
    } else {
      const key = pbkdf2Sync(password, Buffer.from(salt, "base64"), ITERATIONS, 32, "sha256");
      const work = `${dest}.new`;
      rmSync(work, { recursive: true, force: true });
      mkdirSync(path.join(work, "a"), { recursive: true });
      const names = new Map();
      let bytes = 0;
      for (const rel of refs) {
        const plain = readFileSync(path.join(source, rel));
        const enc = encrypt(key, plain);
        const name = `a/${createHash("sha256").update(enc).digest("hex").slice(0, 20)}.bin`;
        writeFileSync(path.join(work, name), enc);
        names.set(rel, `${name}|${MIME[path.extname(rel).toLowerCase()] || "application/octet-stream"}`);
        bytes += enc.length;
      }
      // point the page at the encrypted files: src -> data-enc-src, poster -> data-enc-poster
      html = html.replace(/\b(src|poster)="([^"]+)"/g, (all, attr, val) => (names.has(val) ? `data-enc-${attr}="${names.get(val)}"` : all));
      html = html.includes("</body>") ? html.replace("</body>", `${LOADER}\n</body>`) : html + LOADER;
      const page = encrypt(key, Buffer.from(html, "utf8"));
      const pageFile = `p-${createHash("sha256").update(page).digest("hex").slice(0, 20)}.bin`;
      writeFileSync(path.join(work, pageFile), page);
      if (dl.length) mkdirSync(path.join(work, "download"), { recursive: true });
      for (const [from, name] of dl) copyFileSync(from, path.join(work, "download", name));
      writeFileSync(path.join(work, "index.html"), shell(salt, pageFile));
      writeFileSync(path.join(work, ".stamp"), `${stamp}\n`);
      const old = `${dest}.old`;
      rmSync(old, { recursive: true, force: true });
      if (existsSync(dest)) renameSync(dest, old);
      try {
        renameSync(work, dest);
      } catch (err) {
        if (existsSync(old) && !existsSync(dest)) renameSync(old, dest); // keep serving the last copy
        throw err;
      }
      rmSync(old, { recursive: true, force: true });
      say(`serving the guide at /${ROUTE}: encrypted page + ${refs.size} pictures and videos (${(bytes / 1048576).toFixed(1)} MB) from ${source}; downloads: ${dl.map((d) => d[1]).join(", ") || "none"}`);
    }
  }
} catch (err) {
  say(`not published: ${err && err.message ? err.message : err}`);
}
