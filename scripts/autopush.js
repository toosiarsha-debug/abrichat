#!/usr/bin/env node
/* eslint-disable no-console */
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const ignoreDirs = new Set([".git", "node_modules", "public/uploads"]);
const ignoreFilePatterns = [/\.sqlite$/, /\.db$/, /\.log$/, /\.DS_Store$/, /\.pid$/];

function shouldIgnore(filePath) {
  const rel = path.relative(repo, filePath);
  if (!rel || rel.startsWith("..")) return true;
  const parts = rel.split(path.sep);
  if (parts.some((p) => ignoreDirs.has(p))) return true;
  return ignoreFilePatterns.some((re) => re.test(rel));
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: repo }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout.toString().trim());
    });
  });
}

let timer = null;
let running = false;

async function gitPush() {
  if (running) return;
  running = true;
  try {
    const status = await run("git", ["status", "--porcelain"]);
    if (!status) {
      running = false;
      return;
    }
    await run("git", ["add", "-A"]);
    const msg = `auto: update ${new Date().toISOString()}`;
    try {
      await run("git", ["commit", "-m", msg]);
    } catch (err) {
      const stderr = String(err.stderr || "");
      if (!stderr.includes("nothing to commit")) throw err;
    }
    await run("git", ["push"]);
  } catch (err) {
    console.error("autopush error:", err.message || err);
  } finally {
    running = false;
  }
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(gitPush, 1500);
}

function watchDir(dir) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach((ent) => {
    const full = path.join(dir, ent.name);
    if (shouldIgnore(full)) return;
    if (ent.isDirectory()) watchDir(full);
  });
}

watchDir(repo);

fs.watch(repo, { recursive: true }, (event, filename) => {
  if (!filename) return;
  const full = path.join(repo, filename);
  if (shouldIgnore(full)) return;
  schedule();
});

console.log("autopush watching", repo);
