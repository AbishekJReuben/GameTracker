#!/usr/bin/env node
// Puts the Game Ideas Wall where the discovery server serves it:
//
//   https://discovery.chilloutgamestudio.com/gameideas
//
// The page is built in another repo (PlayStoreApps/Gap_Research: scripts/telegram/*.py write
// viz/telegram_ideas.html and viz/media_telegram/). The signaling server serves everything under
// signaling/static (its ServeDir fallback, with byte ranges, so videos seek), so the wall is a
// folder there: signaling/static/gameideas. It is not in git here (.gitignore) and is copied in:
//
//   - at every start of the discovery server (scripts/Start-DiscoveryPublic.ps1);
//   - after every client build (npm run discovery:build empties signaling/static);
//   - whenever the wall is rebuilt: npm run gameideas:publish
//
// Usage: node scripts/publish-gameideas.mjs [Gap_Research viz folder]
//   The source is the argument, else GAMEIDEAS_SOURCE, else the path below.
// Only changed files are copied (size + mtime), each to a .new name first and then renamed, so a
// power cut mid-copy never leaves a half file served. Files gone from the source are removed.
// The raw Instagram downloads are skipped: the page plays the light copies in media_telegram/v/.
// It never fails its caller: a start or a client build goes on without the wall.

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE = "H:/Works/ChilloutGames/2026/October/PlayStoreApps/Gap_Research/viz";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dest = path.join(repo, "signaling", "static", "gameideas");
const source = path.resolve(process.argv[2] || process.env.GAMEIDEAS_SOURCE || DEFAULT_SOURCE);

function say(message) {
  console.log(`[gameideas] ${message}`);
  try {
    const logs = path.join(repo, ".logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, "gameideas.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // a log that cannot be written stops nothing
  }
}

// [source file, served path] pairs
function wanted() {
  const out = [[path.join(source, "telegram_ideas.html"), "index.html"]];
  const media = path.join(source, "media_telegram");
  for (const name of readdirSync(media)) {
    const full = path.join(media, name);
    if (name.endsWith(".part") || name.endsWith(".tmp")) continue;
    if (statSync(full).isDirectory()) {
      if (name !== "v") continue;
      for (const f of readdirSync(full)) {
        if (/\.(mp4|jpg)$/i.test(f) && !f.includes(".part")) out.push([path.join(full, f), `media_telegram/v/${f}`]);
      }
    } else if (/\.(jpg|jpeg|png|webp|js)$/i.test(name)) {
      out.push([full, `media_telegram/${name}`]);
    }
  }
  return out;
}

try {
  if (!existsSync(path.join(source, "telegram_ideas.html")) || !existsSync(path.join(source, "media_telegram", "telegram_ideas_data.js"))) {
    say(`no wall build at ${source}; ${existsSync(path.join(dest, "index.html")) ? "still serving the last copy" : "nothing is served at /gameideas"}`);
  } else {
    const list = wanted();
    let copied = 0;
    // media first, the page last, so a visitor mid-copy never gets a page pointing at missing files
    const ordered = list.filter(([, rel]) => rel !== "index.html").concat(list.filter(([, rel]) => rel === "index.html"));
    // Cloudflare keeps .js for hours: point the page at its data file by version, so a new
    // build is seen at once (the page itself is served uncached).
    const dataStat = statSync(path.join(source, "media_telegram", "telegram_ideas_data.js"));
    const version = `${dataStat.size.toString(36)}${Math.round(dataStat.mtimeMs).toString(36)}`;
    for (const [from, rel] of ordered) {
      const to = path.join(dest, rel);
      const s = statSync(from);
      if (rel === "index.html") {
        const html = readFileSync(from, "utf8").replace(/media_telegram\/telegram_ideas_data\.js(\?v=[\w]+)?"/, `media_telegram/telegram_ideas_data.js?v=${version}"`);
        mkdirSync(path.dirname(to), { recursive: true });
        writeFileSync(`${to}.new`, html);
        renameSync(`${to}.new`, to);
        copied += 1;
        continue;
      }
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
    const keep = new Set(list.map(([, rel]) => path.normalize(rel)));
    let removed = 0;
    const walk = (dir, rel = "") => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const r = path.join(rel, e.name);
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
        else if (!keep.has(path.normalize(r))) { rmSync(path.join(dir, e.name), { force: true }); removed += 1; }
      }
    };
    walk(dest);
    say(`serving the Game Ideas Wall at /gameideas: ${list.length} files (${copied} copied, ${removed} removed) from ${source}`);
  }
} catch (err) {
  say(`not published: ${err && err.message ? err.message : err}`);
}
