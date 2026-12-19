#!/usr/bin/env node
// site-build-checks: empty-alt content images (FAIL), redirect chains over one
// hop (FAIL), pages with fewer than 3 internal pages linking in (WARN).
// Exit 0 = pass or warnings only, 1 = FAILs, 2 = the check could not run.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { runChecks, UA } from "../lib/check.mjs";

const HELP = `usage: site-build-checks --base <url> [options]

  --base URL            site to check (local server or a deployed URL)
  --start "CMD"         start this server first (e.g. "npx next start -p 4310"), stop it after
  --project DIR         repo root: reads vercel.json, .next/routes-manifest.json, next.config.*, git history (default: cwd)
  --config FILE         JSON config (default: <project>/site-checks.config.json if present)
  --max-pages N         page cap (default 500)
  --min-inbound N       WARN below this many distinct linking pages (default 3)
  --exclude PREFIX      path prefix to skip (repeatable), e.g. /stores
  --url PATH            extra path to check (repeatable), e.g. a legacy URL
  --urls-file FILE      extra paths, one per line
  --recent-days N       also check app/ and pages/ routes added in the last N days (default 30)
  --site-host HOST      extra hostname that counts as this site (repeatable)
  --delay MS            gap between requests per site (default 0 local, 1000 remote)
  --concurrency N       parallel requests (default 6 local, 1 remote)
  --mode fail|warn      warn: report FAILs but exit 0 (default fail)
  --baseline FILE       known FAIL ids: reported, do not fail the run
  --write-baseline FILE write the current FAIL ids to FILE
  --host-variants-warn  report http/www host chains as warnings (they are platform redirects)
  --json FILE           write the full report as JSON
  --quiet               only the summary`;

const argv = process.argv.slice(2);
const multi = new Set(["--exclude", "--url", "--site-host"]);
const flags = new Set(["--host-variants-warn", "--quiet", "--help", "-h", "--no-host-checks"]);
const a = {};
for (let i = 0; i < argv.length; i++) {
  const k = argv[i];
  if (flags.has(k)) { a[k] = true; continue; }
  const v = argv[++i];
  if (multi.has(k)) (a[k] ||= []).push(v); else a[k] = v;
}
if (a["--help"] || a["-h"] || !a["--base"]) { console.log(HELP); process.exit(a["--base"] ? 0 : 2); }

const project = path.resolve(a["--project"] || ".");
const cfgFile = a["--config"] || path.join(project, "site-checks.config.json");
const cfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
const urls = [...(cfg.urls || []), ...(a["--url"] || [])];
if (a["--urls-file"]) urls.push(...fs.readFileSync(a["--urls-file"], "utf8").split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#")));
const num = (k, d) => (a[k] != null ? Number(a[k]) : d);

const opts = {
  base: a["--base"],
  project,
  maxPages: num("--max-pages", cfg.maxPages ?? 500),
  minInbound: num("--min-inbound", cfg.minInbound ?? 3),
  exclude: [...(cfg.exclude || []), ...(a["--exclude"] || [])],
  urls,
  recentDays: num("--recent-days", cfg.recentDays ?? 30),
  siteHosts: [...(cfg.siteHosts || []), ...(a["--site-host"] || [])],
  delay: a["--delay"] != null ? Number(a["--delay"]) : undefined,
  concurrency: a["--concurrency"] != null ? Number(a["--concurrency"]) : undefined,
  mode: a["--mode"] || cfg.mode || "fail",
  baseline: a["--baseline"] || (cfg.baseline ? path.join(project, cfg.baseline) : null),
  writeBaseline: a["--write-baseline"],
  hostVariantsAsWarn: !!(a["--host-variants-warn"] || cfg.hostVariantsAsWarn),
  hostChecks: !a["--no-host-checks"],
};

let server = null;
async function startServer(cmd) {
  server = spawn(cmd, { shell: true, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, PORT: new URL(opts.base).port || "3000" } });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  const until = Date.now() + 120000;
  while (Date.now() < until) {
    if (server.exitCode != null) throw new Error(`server exited (${server.exitCode}):\n${log.slice(-2000)}`);
    try { await fetch(opts.base, { redirect: "manual", headers: { "user-agent": UA } }); return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server did not answer at ${opts.base} within 120s:\n${log.slice(-2000)}`);
}
function stopServer() { if (server && server.exitCode == null) { try { process.kill(-server.pid, "SIGTERM"); } catch {} } }
process.on("exit", stopServer);

const t0 = Date.now();
let report;
try {
  if (a["--start"]) await startServer(a["--start"]);
  report = await runChecks(opts);
} catch (e) {
  console.error(`site-build-checks: could not run: ${e.stack || e}`);
  stopServer();
  process.exit(2);
}
stopServer();

if (report.error) {
  console.error(`site-build-checks: could not run: ${report.error}`);
  for (const n of report.notes || []) console.error(`  note: ${n}`);
  process.exit(2);
}
if (a["--json"]) fs.writeFileSync(a["--json"], JSON.stringify(report, null, 2));

const gh = !!process.env.GITHUB_ACTIONS;
const quiet = !!a["--quiet"];
const SHOW = 25;
const byCheck = (list, c) => list.filter((x) => x.check === c);
const altFails = byCheck(report.fails, "image-alt");
const redirFails = byCheck(report.fails, "redirect-chain");
const low = byCheck(report.warns, "low-inbound");
const otherWarns = report.warns.filter((w) => w.check !== "low-inbound");
const failLabel = report.mode === "warn" ? "FAIL (warn mode, not blocking)" : "FAIL";
const out = [];
const p = (s = "") => out.push(s);

p(`site-build-checks ${report.base}  pages=${report.stats.pages} images=${report.stats.images} slash-variants=${report.stats.slashVariantsTested} redirect-sources=${report.stats.redirectSourcesTested} requests=${report.stats.requests} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
for (const n of report.notes) p(`  note: ${n}`);
if (!quiet) {
  p();
  p(`[1] content images with empty or missing alt: ${altFails.length} ${altFails.length ? failLabel : "PASS"}  (decorative exempt: ${report.stats.decorativeExempt}, tracking pixels skipped: ${report.stats.trackingPixels})`);
  for (const g of report.groups.altBySelector.slice(0, 10)) p(`    ${g.count} x ${g.selector}  on ${g.pages.length} page(s), e.g. ${g.pages[0]}  src ${g.example}`);
  for (const f of altFails.slice(0, SHOW)) p(`    ${f.page}  ${f.problem}  ${f.src}`);
  if (altFails.length > SHOW) p(`    ... ${altFails.length - SHOW} more (see --json)`);
  p();
  p(`[2] redirect chains over one hop: ${redirFails.length} ${redirFails.length ? failLabel : "PASS"}`);
  for (const f of redirFails.slice(0, SHOW)) p(`    [${f.kind}] ${f.hops} hops${f.loop ? " (loop)" : ""}: ${f.chain}`);
  if (redirFails.length > SHOW) p(`    ... ${redirFails.length - SHOW} more`);
  p();
  p(`[3] pages with fewer than ${opts.minInbound} internal pages linking in: ${low.length} ${low.length ? "WARN" : "PASS"}`);
  for (const w of low.slice(0, SHOW * 2)) p(`    ${w.page}  ${w.inbound} in${w.new ? " (NEW route)" : ""}${w.inbound ? `  from ${w.from.join(", ")}` : w.inSitemap ? "  (sitemap only: orphan)" : ""}`);
  if (low.length > SHOW * 2) p(`    ... ${low.length - SHOW * 2} more`);
  if (otherWarns.length) { p(); p(`other warnings: ${otherWarns.length}`); for (const w of otherWarns.slice(0, SHOW)) p(`    [${w.check}] ${w.detail || `${w.page || w.start || ""} ${w.src || w.chain || ""}`}`); }
  if (report.known.length) { p(); p(`known (baseline) failures, not blocking: ${report.known.length}`); }
}
const failing = report.fails.length > 0 && report.mode !== "warn";
p();
p(`RESULT: ${failing ? "FAIL" : report.fails.length ? "PASS (warn mode)" : "PASS"}  fails=${report.fails.length} (alt=${altFails.length} redirect=${redirFails.length}) warns=${report.warns.length} (low-inbound=${low.length}) known=${report.known.length}`);
console.log(out.join("\n"));

if (gh) {
  const lvl = failing ? "error" : "warning";
  for (const g of report.groups.altBySelector.slice(0, 20)) console.log(`::${lvl} title=empty alt on content image::${g.count} image(s) at ${g.selector}, e.g. ${g.pages[0]} ${g.example}`);
  for (const f of redirFails.slice(0, 30)) console.log(`::${lvl} title=redirect chain (${f.hops} hops)::${f.chain}`);
  for (const w of low.slice(0, 30)) console.log(`::warning title=low inbound links (${w.inbound})::${w.page}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [`### site-build-checks: ${failing ? "FAIL" : "PASS"}`, "", "| check | result |", "|---|---|",
      `| content images with empty alt | ${altFails.length} |`, `| redirect chains over 1 hop | ${redirFails.length} |`, `| pages with < ${opts.minInbound} inbound | ${low.length} (warn) |`, "",
      "```", ...out.slice(0, 200), "```"].join("\n");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  }
}
process.exit(failing ? 1 : 0);
