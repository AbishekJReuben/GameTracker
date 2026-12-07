#!/usr/bin/env node
// Puts the CashewSort web demo (Chillout Studio's AI cashew grader) where the discovery server serves it:
//
//   https://discovery.chilloutgamestudio.com/cashewdemo/
//
// The demo is built in another repo (December/CashewSort: `npm run build` in web/ writes web/dist:
// index.html, sw.js, b/<hash>/ code + ONNX Runtime Web, m/<hash>/ models + demo images). The signaling
// server serves everything under signaling/static (its ServeDir fallback), so the demo is a folder there:
// signaling/static/cashewdemo. It is not in git here (.gitignore) and is copied in:
//
//   - at every start of the discovery server (scripts/Start-DiscoveryPublic.ps1);
//   - after every client build (npm run discovery:build empties signaling/static);
//   - by the demo's own build, and on npm run cashewdemo:publish
//
// Usage: node scripts/publish-cashewdemo.mjs [CashewSort web/dist folder]
//   The source is the argument, else CASHEWDEMO_SOURCE, else the path below.
// Only changed files are copied (size + mtime), each to a .new name first and then renamed, so a power
// cut mid-copy never leaves a half file served; the page goes last, so it never points at missing files.
// Files gone from the source (older hashed builds) are removed. It never fails its caller.

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE = "H:/Works/ChilloutGames/2026/December/CashewSort/web/dist";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dest = path.join(repo, "signaling", "static", "cashewdemo");
const source = path.resolve(process.argv[2] || process.env.CASHEWDEMO_SOURCE || DEFAULT_SOURCE);

function say(message) {
  console.log(`[cashewdemo] ${message}`);
  try {
    const logs = path.join(repo, ".logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, "cashewdemo.log"), `${new Date().toISOString()} ${message}\n`);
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
  if (!existsSync(path.join(source, "index.html")) || !existsSync(path.join(source, "sw.js"))) {
    say(`no demo build at ${source}; ${existsSync(path.join(dest, "index.html")) ? "still serving the last copy" : "nothing is served at /cashewdemo"}`);
  } else {
    const list = files(source);
    const ordered = list.filter((r) => r !== "index.html").concat(["index.html"]);
    let copied = 0;
    for (const rel of ordered) {
      const from = path.join(source, rel);
      const to = path.join(dest, rel);
      const s = statSync(from);
      if (existsSync(to)) {
        const d = statSync(to);
        if (d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 2000) continue;
      }
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(from, `${to}.new`);
      utimesSync(`${to}.new`, s.atime, s.mtime);
      renameSync(`${to}.new`, to);
      copied += 1;
    }
    const keep = new Set(list);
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
    say(`serving the CashewSort demo at /cashewdemo: ${list.length} files (${copied} copied, ${removed} removed) from ${source}`);
  }
} catch (err) {
  say(`not published: ${err && err.message ? err.message : err}`);
}
