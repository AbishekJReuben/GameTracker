#!/usr/bin/env node
// Puts the TNPSC exam practice app where the discovery server serves it:
//
//   https://discovery.chilloutgamestudio.com/examprep
//
// The app is built in another folder (November/TNPSC: a single-page app in app/, its papers in
// app/data, written by tools/build.py and tools/extract.py there). The signaling server serves
// everything under signaling/static (its ServeDir fallback), so the app is a folder there:
// signaling/static/examprep. It is not in git here (.gitignore) and is copied in:
//
//   - at every start of the discovery server (scripts/Start-DiscoveryPublic.ps1);
//   - after every client build (npm run discovery:build empties signaling/static);
//   - whenever the papers change: npm run examprep:publish
//
// Usage: node scripts/publish-examprep.mjs [TNPSC app folder]
//   The source is the argument, else EXAMPREP_SOURCE, else the path below.
//
// Cloudflare and phones keep pictures and .json for hours (Cache-Control: max-age=14400), and a
// rebuilt paper keeps its file names. So the data goes to a folder named by its content,
// examprep/d/<version>/, and the page (served uncached) is pointed at it through its
// <meta name="data-root">. A new version is copied to a .new folder and renamed, then the page
// is switched; the previous version stays for visitors mid-test, older ones are removed. A power
// cut mid-copy leaves only a .new folder, cleared on the next run. Unchanged data copies nothing.
// It never fails its caller: a start or a client build goes on without the app.

import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE = "H:/Works/ChilloutGames/2026/November/TNPSC/app";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dest = path.join(repo, "signaling", "static", "examprep");
const source = path.resolve(process.argv[2] || process.env.EXAMPREP_SOURCE || DEFAULT_SOURCE);

function say(message) {
  console.log(`[examprep] ${message}`);
  try {
    const logs = path.join(repo, ".logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, "examprep.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // a log that cannot be written stops nothing
  }
}

// every data file as [relative path, size, mtime], sorted
function listData(dir, rel = "", out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.endsWith(".tmp") || e.name.endsWith(".new") || e.name.endsWith(".part")) continue;
    const full = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) listData(full, r, out);
    else {
      const s = statSync(full);
      out.push([r, s.size, Math.round(s.mtimeMs)]);
    }
  }
  return out;
}

try {
  const page = path.join(source, "index.html");
  const data = path.join(source, "data");
  if (!existsSync(page) || !existsSync(path.join(data, "index.json"))) {
    say(`no app at ${source}; ${existsSync(path.join(dest, "index.html")) ? "still serving the last copy" : "nothing is served at /examprep"}`);
  } else {
    const files = listData(data).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const version = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 12);
    const dRoot = path.join(dest, "d");
    const target = path.join(dRoot, version);
    mkdirSync(dRoot, { recursive: true });
    for (const name of readdirSync(dRoot)) {
      if (name.endsWith(".new")) rmSync(path.join(dRoot, name), { recursive: true, force: true });
    }
    let copied = 0;
    if (!existsSync(target)) {
      const tmp = `${target}.new`;
      // a file that is the same (size and time) as in the version now served is linked to that copy: no second
      // copy on the disk and seconds instead of half a minute. Published files are never written to, so a link is safe
      const last = readdirSync(dRoot)
        .filter((n) => !n.endsWith(".new"))
        .map((n) => [n, statSync(path.join(dRoot, n)).mtimeMs])
        .sort((a, b) => b[1] - a[1])[0];
      const made = new Set();
      for (const [rel, size, time] of files) {
        const to = path.join(tmp, rel);
        const dir = path.dirname(to);
        if (!made.has(dir)) { mkdirSync(dir, { recursive: true }); made.add(dir); }
        if (last) {
          try {
            const old = path.join(dRoot, last[0], rel);
            const s = statSync(old);
            if (s.size === size && Math.round(s.mtimeMs) === time) { linkSync(old, to); continue; }
          } catch {
            // not in the last version, or it cannot be linked: copied below
          }
        }
        copyFileSync(path.join(data, rel), to);
        copied += 1;
      }
      renameSync(tmp, target);
    }
    // the app's other files next to the page (manifest, icons, the service worker sw.js), each written
    // whole then renamed, so a power cut never leaves half a file
    let assets = 0;
    for (const e of readdirSync(source, { withFileTypes: true })) {
      if (!e.isFile() || e.name === "index.html" || /\.(tmp|new|part)$/.test(e.name)) continue;
      const from = path.join(source, e.name);
      const to = path.join(dest, e.name);
      if (existsSync(to) && statSync(to).size === statSync(from).size && readFileSync(to).equals(readFileSync(from))) continue;
      copyFileSync(from, `${to}.new`);
      renameSync(`${to}.new`, to);
      assets += 1;
    }
    // other frontends in subfolders (e.g. notebook/, a separate edition): copied whole, each html page pointed
    // at the same data version through its own <meta name="data-root"> (relative to its folder)
    const copyTree = (from, to, depth) => {
      mkdirSync(to, { recursive: true });
      for (const e of readdirSync(from, { withFileTypes: true })) {
        if (/\.(tmp|new|part)$/.test(e.name)) continue;
        const f = path.join(from, e.name), t = path.join(to, e.name);
        if (e.isDirectory()) { copyTree(f, t, depth + 1); continue; }
        let bytes = readFileSync(f);
        if (e.name.endsWith(".html")) {
          const rel = "../".repeat(depth) + `d/${version}/`;
          let h = bytes.toString("utf8");
          if (/<meta name="data-root"[^>]*>/.test(h)) h = h.replace(/<meta name="data-root"[^>]*>/, `<meta name="data-root" content="${rel}">`);
          bytes = Buffer.from(h, "utf8");
        }
        if (existsSync(t) && readFileSync(t).equals(bytes)) continue;
        writeFileSync(`${t}.new`, bytes);
        renameSync(`${t}.new`, t);
        assets += 1;
      }
    };
    for (const e of readdirSync(source, { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== "data" && e.name !== "d") copyTree(path.join(source, e.name), path.join(dest, e.name), 1);
    }
    // the page last, pointed at this version
    let html = readFileSync(page, "utf8");
    const meta = `<meta name="data-root" content="d/${version}/">`;
    html = /<meta name="data-root"[^>]*>/.test(html) ? html.replace(/<meta name="data-root"[^>]*>/, meta) : html.replace("<head>", `<head>\n${meta}`);
    writeFileSync(path.join(dest, "index.html.new"), html);
    renameSync(path.join(dest, "index.html.new"), path.join(dest, "index.html"));
    // keep this version and the one before it (by age); remove the rest
    const older = readdirSync(dRoot)
      .filter((n) => !n.endsWith(".new") && n !== version)
      .map((n) => [n, statSync(path.join(dRoot, n)).mtimeMs])
      .sort((a, b) => b[1] - a[1]);
    for (const [n] of older.slice(1)) rmSync(path.join(dRoot, n), { recursive: true, force: true });
    say(`serving the exam practice app at /examprep: data version ${version}, ${files.length} files (${copied} copied), ${assets} app files updated, from ${source}`);
  }
} catch (err) {
  say(`not published: ${err && err.message ? err.message : err}`);
}
