#!/usr/bin/env node
// I copy the built web UI into the Android app's assets so the WebView
// can serve it straight from the APK. I only ever copy from dist/.

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// I resolve everything from my own location so I work no matter what
// directory you happen to run me from.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = path.join(ROOT, "dist");
const DEST = path.join(ROOT, "android", "app", "src", "main", "assets", "www");

function countFiles(dir) {
  let count = 0;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) count += countFiles(full);
    else count += 1;
  }
  return count;
}

if (!existsSync(path.join(SOURCE, "index.html"))) {
  console.error("[sync:android] No dist/index.html found. Run npm run build:ui first.");
  process.exit(1);
}

rmSync(DEST, { recursive: true, force: true });
mkdirSync(DEST, { recursive: true });
cpSync(SOURCE, DEST, { recursive: true });

const count = countFiles(DEST);
console.log(`[sync:android] Copied ${count} file(s) to ${path.relative(ROOT, DEST)}/ — your Android WebView is ready to load it.`);
