#!/usr/bin/env node
// Puts the cashew sorting game (crowd labelling for Chillout Studio's cashew grader) where the discovery server
// serves it:
//
//   https://discovery.chilloutgamestudio.com/cashewsort/         the game (static, signaling/static/cashewsort)
//   https://discovery.chilloutgamestudio.com/cashewsort/api/...  votes and labels (signaling/src/cashewsort.rs)
//
// The game is built in another repo (December/CashewSort: `node sortgame/build.mjs` writes sortgame/dist and
// sortgame/server/items.json). This copies:
//   - dist into signaling/static/cashewsort (gitignored), only changed files, each to a .new name then renamed,
//     the pages last; files gone from the build are removed;
//   - server/items.json (the kernels' truths and check flags, never served) into signaling/cashewsort-runtime,
//     where the server reloads it within seconds. Votes, sorters and the admin key live there too and are never
//     touched by this script.
// It runs at every start of the discovery server (scripts/Start-DiscoveryPublic.ps1), after every client build
// (npm run discovery:build empties signaling/static), and from the game's own build. It never fails its caller.
//
// Usage: node scripts/publish-cashewsort.mjs [sortgame/dist] [sortgame/server]

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_GAME = "H:/Works/ChilloutGames/2026/December/CashewSort/sortgame";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dest = path.join(repo, "signaling", "static", "cashewsort");
const runtime = path.join(repo, "signaling", "cashewsort-runtime");
const game = process.env.CASHEWSORT_SOURCE || DEFAULT_GAME;
const source = path.resolve(process.argv[2] || path.join(game, "dist"));
const server = path.resolve(process.argv[3] || path.join(game, "server"));

function say(message) {
  console.log(`[cashewsort] ${message}`);
  try {
    const logs = path.join(repo, ".logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, "cashewsort.log"), `${new Date().toISOString()} ${message}\n`);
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

function copyIfChanged(from, to) {
  const s = statSync(from);
  if (existsSync(to)) {
    const d = statSync(to);
    if (d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 2000) return false;
  }
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, `${to}.new`);
  utimesSync(`${to}.new`, s.atime, s.mtime);
  renameSync(`${to}.new`, to);
  return true;
}

try {
  // the kernels first: a page must never ask for a lot the server cannot fill
  const items = path.join(server, "items.json");
  if (existsSync(items)) {
    JSON.parse(readFileSync(items, "utf8"));            // never install a broken manifest
    if (copyIfChanged(items, path.join(runtime, "items.json"))) say("installed a new items.json for the server");
  } else say(`no items.json at ${server}; ${existsSync(path.join(runtime, "items.json")) ? "the server keeps its copy" : "the server has no kernels"}`);

  if (!existsSync(path.join(source, "index.html"))) {
    say(`no game build at ${source}; ${existsSync(path.join(dest, "index.html")) ? "still serving the last copy" : "nothing is served at /cashewsort"}`);
  } else {
    const list = files(source);
    const pages = ["index.html", "admin/index.html"];
    const ordered = list.filter((r) => !pages.includes(r)).concat(pages.filter((p) => list.includes(p)));
    let copied = 0;
    for (const rel of ordered) if (copyIfChanged(path.join(source, rel), path.join(dest, rel))) copied += 1;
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
    say(`serving the sorting game at /cashewsort: ${list.length} files (${copied} copied, ${removed} removed) from ${source}`);
  }
} catch (err) {
  say(`not published: ${err && err.message ? err.message : err}`);
}
