#!/usr/bin/env node
// Puts the Neon Unwind playable ad where the discovery server serves it:
//
//   https://discovery.chilloutgamestudio.com/neonunwindad
//
// The signaling server serves everything under signaling/static (its ServeDir
// fallback), so the ad is a folder there: signaling/static/neonunwindad. It is
// another project's build (Arrow-Puzzle, Tools/Playable/build.py, which makes
// Builds/Marketing/playable/web: index.html + b/<build>/...), so it is not in
// git here (.gitignore) and is copied in:
//
//   - at every start of the discovery server (scripts/Start-DiscoveryPublic.ps1),
//     i.e. at every logon through the "GameTracker Discovery" scheduled task;
//   - after every client build (npm run discovery:build empties signaling/static);
//   - by the ad's own build, each time it is rebuilt.
//
// Usage: node scripts/publish-neonunwind-ad.mjs [source folder]
//   The source is the argument, else NEONUNWIND_AD_SOURCE, else the path below.
//   With no build there it keeps whatever is served, and says so.
//
// It never fails its caller: a start or a client build goes on without the ad.
// Order matters to whoever opens the page mid-copy: the new build's files
// first, then the page that points at them, then the old build's files away.

import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE = "H:/Works/ChilloutGames/2026/November/Arrow-Puzzle/Builds/Marketing/playable/web";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dest = path.join(repo, "signaling", "static", "neonunwindad");
const source = path.resolve(process.argv[2] || process.env.NEONUNWIND_AD_SOURCE || DEFAULT_SOURCE);

function say(message) {
  console.log(`[neonunwindad] ${message}`);
  try {
    const logs = path.join(repo, ".logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, "neonunwindad.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // a log that cannot be written stops nothing
  }
}

function buildsIn(folder) {
  try {
    return readdirSync(path.join(folder, "b"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.endsWith(".new"))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

try {
  const builds = buildsIn(source);
  if (!existsSync(path.join(source, "index.html")) || builds.length === 0) {
    const served = buildsIn(dest);
    say(`no ad build at ${source}; ${served.length ? `still serving build ${served.join(", ")}` : "nothing is served at /neonunwindad"}`);
  } else {
    mkdirSync(path.join(dest, "b"), { recursive: true });
    let copied = 0;
    for (const build of builds) {
      const to = path.join(dest, "b", build);
      if (existsSync(to)) continue; // a build's folder is named by its content: there already means the same
      const fresh = `${to}.new`;
      rmSync(fresh, { recursive: true, force: true }); // (a copy cut short, by a power cut say)
      cpSync(path.join(source, "b", build), fresh, { recursive: true });
      renameSync(fresh, to);
      copied += 1;
    }
    const page = path.join(dest, "index.html");
    copyFileSync(path.join(source, "index.html"), `${page}.new`);
    renameSync(`${page}.new`, page);
    for (const entry of readdirSync(path.join(dest, "b"))) {
      if (!builds.includes(entry)) rmSync(path.join(dest, "b", entry), { recursive: true, force: true });
    }
    say(`serving build ${builds.join(", ")} at /neonunwindad (${copied ? "copied" : "already there"}) from ${source}`);
  }
} catch (problem) {
  say(`could not publish the ad: ${problem && problem.message ? problem.message : problem}`);
}
