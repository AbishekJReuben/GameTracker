#!/usr/bin/env node
// Puts The Way (the Gospel-walk book, OpusPlay/the-way) where the discovery server serves it:
//
//   https://discovery.chilloutgamestudio.com/theway/
//
// so that people without an Android phone can read it in a browser. The book is built in another repo
// (October/OpusPlay: `python the-way/tools/build.py` writes the-way/dist: index.html, app.js?<build>,
// way.css, sw.js, fonts, img, the Bibles, the baked figures in baked/, the voices in audio/ and times/).
// The signaling server serves everything under signaling/static (its ServeDir fallback), so the book is a
// folder there: signaling/static/theway. It is not in git here (.gitignore) and is copied in:
//
//   - at every start of the discovery server (scripts/Start-DiscoveryPublic.ps1);
//   - after every client build (npm run discovery:build empties signaling/static);
//   - after the book is rebuilt: npm run theway:publish
//
// Usage: node scripts/publish-theway.mjs [the-way dist folder]
//   The source is the argument, else THEWAY_SOURCE, else the path below.
// Only changed files are copied (size + mtime), each to a .new name first and then renamed, so a power cut
// mid-copy never leaves a half file served; the page and its service worker go last, so they never point
// at files not yet there. Files gone from the source are removed. It never fails its caller.
//
// The baked figures and land (baked/*.bin, about 150 MB) are also written gzipped beside themselves, at half the
// size, because Cloudflare does not compress them: on the web the book and its service worker ask for <name>.bin.gz
// first. A .gz carries its table's mtime, so it is only made again when that table changes.

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE = "H:/Works/ChilloutGames/2026/October/OpusPlay/the-way/dist";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dest = path.join(repo, "signaling", "static", "theway");
const source = path.resolve(process.argv[2] || process.env.THEWAY_SOURCE || DEFAULT_SOURCE);

function say(message) {
  console.log(`[theway] ${message}`);
  try {
    const logs = path.join(repo, ".logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, "theway.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // a log that cannot be written stops nothing
  }
}

function files(dir, rel = "") {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...files(path.join(dir, e.name), r));
    else if (!e.name.endsWith(".new")) out.push(r);
  }
  return out;
}

try {
  if (!existsSync(path.join(source, "index.html")) || !existsSync(path.join(source, "app.js")) || !existsSync(path.join(source, "baked", "him.bin"))) {
    say(`no book build at ${source}; ${existsSync(path.join(dest, "index.html")) ? "still serving the last copy" : "nothing is served at /theway"}`);
  } else {
    const list = files(source);
    const last = ["sw.js", "index.html"];
    let copied = 0;
    mkdirSync(dest, { recursive: true });
    const copy = (rel) => {
      const from = path.join(source, rel);
      const to = path.join(dest, rel);
      const s = statSync(from);
      if (existsSync(to)) {
        const d = statSync(to);
        if (d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 2000) return;
      }
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(from, `${to}.new`);
      utimesSync(`${to}.new`, s.atime, s.mtime);
      renameSync(`${to}.new`, to);
      copied += 1;
    };
    list.filter((r) => !last.includes(r)).forEach(copy);
    let packed = 0;
    for (const rel of list.filter((r) => /^baked\/[^/]+\.bin$/.test(r))) {
      const to = path.join(dest, rel), gz = `${to}.gz`, s = statSync(to);
      if (existsSync(gz) && Math.abs(statSync(gz).mtimeMs - s.mtimeMs) < 2000) continue;
      writeFileSync(`${gz}.new`, gzipSync(readFileSync(to), { level: 9 }));
      utimesSync(`${gz}.new`, s.atime, s.mtime);
      renameSync(`${gz}.new`, gz);
      packed += 1;
    }
    last.filter((r) => list.includes(r)).forEach(copy);
    const keep = new Set(list.concat(list.filter((r) => /^baked\/[^/]+\.bin$/.test(r)).map((r) => `${r}.gz`)));
    let removed = 0;
    const prune = (dir, rel = "") => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          prune(full, r);
          if (!readdirSync(full).length) rmdirSync(full);
        } else if (!keep.has(r)) { rmSync(full, { force: true }); removed += 1; }
      }
    };
    prune(dest);
    say(`serving The Way at /theway: ${list.length} files (${copied} copied, ${packed} gzipped, ${removed} removed) from ${source}`);
  }
} catch (err) {
  say(`not published: ${err && err.message ? err.message : err}`);
}
