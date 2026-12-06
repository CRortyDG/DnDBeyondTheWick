#!/usr/bin/env node
// Coverage check for PRs. Run `npm run coverage` first, then:
//
//   node scripts/coverage-check.mjs [base-ref]
//
// 1. Floors: each folder in coverage.config.json `floors` must stay at or above its
//    line coverage %. Floors only go up: raise them when a PR lifts a folder.
// 2. Changed lines: with a base ref (CI passes origin/main), the lines this branch adds
//    or edits in the `gated` folders must be at least `changedLines`% covered.
//    Lines that hold no code (comments, types, blank) don't count.
//
// A line that truly can't be tested can be marked `/* v8 ignore next */` with a reason.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const config = JSON.parse(fs.readFileSync(path.join(root, "coverage.config.json"), "utf8"));
const finalPath = path.join(root, "coverage/coverage-final.json");
if (!fs.existsSync(finalPath)) {
  console.error("No coverage/coverage-final.json. Run `npm run coverage` first.");
  process.exit(2);
}
const final = JSON.parse(fs.readFileSync(finalPath, "utf8"));

/** file (repo-relative) → Map<line, hits>, counted the way istanbul's line summary does. */
const lines = new Map();
for (const [abs, fc] of Object.entries(final)) {
  const m = new Map();
  for (const [id, loc] of Object.entries(fc.statementMap)) {
    const line = loc.start.line;
    m.set(line, Math.max(m.get(line) ?? 0, fc.s[id]));
  }
  lines.set(path.relative(root, abs).split(path.sep).join("/"), m);
}

const inFolder = (file, folder) => file === folder || file.startsWith(folder + "/");
const pct = (c, t) => (t === 0 ? 100 : (100 * c) / t);
const out = [];
let failed = false;

// ---- folder floors ----
out.push("### Coverage by folder", "", "| Folder | Lines | Coverage | Floor |", "|---|---|---|---|");
const folders = [...new Set([...Object.keys(config.floors), ...(config.report ?? [])])];
for (const folder of folders) {
  let c = 0;
  let t = 0;
  for (const [file, m] of lines) {
    if (!inFolder(file, folder)) continue;
    for (const hits of m.values()) {
      t++;
      if (hits > 0) c++;
    }
  }
  const p = pct(c, t);
  const floor = config.floors[folder];
  const low = floor !== undefined && p + 1e-9 < floor;
  if (low) failed = true;
  out.push(`| \`${folder}\` | ${c} / ${t} | ${p.toFixed(1)}%${low ? " ❌" : ""} | ${floor === undefined ? "not gated" : floor + "%"} |`);
}

// ---- changed lines ----
const base = process.argv[2];
if (base) {
  const diff = execFileSync("git", ["diff", "--unified=0", "--no-color", `${base}...HEAD`, "--", ...config.gated], { encoding: "utf8", maxBuffer: 64 << 20 });
  /** file → changed line numbers */
  const changed = new Map();
  let file = null;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) file = l === "+++ /dev/null" ? null : l.slice(6);
    else if (file && l.startsWith("@@")) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(l);
      const start = Number(m[1]);
      const n = m[2] === undefined ? 1 : Number(m[2]);
      const set = changed.get(file) ?? new Set();
      for (let i = 0; i < n; i++) set.add(start + i);
      changed.set(file, set);
    }
  }
  let c = 0;
  let t = 0;
  const missed = [];
  for (const [f, set] of changed) {
    const m = lines.get(f);
    if (!m) continue; // not code the coverage run looks at (json, css…)
    const miss = [];
    for (const n of [...set].sort((a, b) => a - b)) {
      if (!m.has(n)) continue;
      t++;
      if (m.get(n) > 0) c++;
      else miss.push(n);
    }
    if (miss.length) missed.push(`${f}: ${ranges(miss)}`);
  }
  const p = pct(c, t);
  const need = config.changedLines;
  const low = t > 0 && p + 1e-9 < need;
  if (low) failed = true;
  out.push("", "### Changed lines", "");
  out.push(t === 0 ? `No changed code lines in ${config.gated.map((g) => `\`${g}\``).join(", ")}.` : `${c} of ${t} changed code lines in ${config.gated.map((g) => `\`${g}\``).join(", ")} are tested: **${p.toFixed(1)}%** (needs ${need}%)${low ? " ❌" : " ✅"}`);
  if (missed.length) out.push("", "Not run by any test:", "", ...missed.map((x) => `- \`${x}\``));
}

const text = out.join("\n");
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
if (failed) {
  console.error("\nCoverage check failed. Add tests for the lines above, or see scripts/coverage-check.mjs.");
  process.exit(1);
}

function ranges(ns) {
  const r = [];
  for (let i = 0; i < ns.length; i++) {
    let j = i;
    while (j + 1 < ns.length && ns[j + 1] === ns[j] + 1) j++;
    r.push(i === j ? `${ns[i]}` : `${ns[i]}-${ns[j]}`);
    i = j;
  }
  return r.join(", ");
}
