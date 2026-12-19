// Known-bad first: every check must FAIL or WARN on the fixture's defects and
// pass its good cases. Run: node --test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createFixture } from "./fixture/server.mjs";
import { runChecks } from "../lib/check.mjs";
import { compileSource, samplePath, applyDestination, vercelEdge } from "../lib/rules.mjs";
import { scan } from "../lib/html.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const nextProject = path.join(here, "fixture", "next-project");
const vercelProject = path.join(here, "fixture", "vercel-project");
const bin = path.join(here, "..", "bin", "site-build-checks.mjs");
const run = promisify(execFile);

const servers = {};
const listen = (mode) => new Promise((r) => { const s = createFixture(mode).listen(0, () => { servers[mode] = s; r(`http://localhost:${s.address().port}`); }); });
let BAD, GOOD, SPA;
before(async () => { BAD = await listen("bad"); GOOD = await listen("good"); SPA = await listen("spa"); });
after(() => Object.values(servers).forEach((s) => s.close()));

const cli = async (args) => {
  try { const { stdout } = await run(process.execPath, [bin, ...args]); return { code: 0, stdout }; }
  catch (e) { return { code: e.code, stdout: e.stdout + e.stderr }; }
};

test("image alt: content image with alt=\"\" FAILS, product card image with no alt FAILS", async () => {
  const r = await runChecks({ base: BAD, project: nextProject, recentDays: 0 });
  const alt = r.fails.filter((f) => f.check === "image-alt");
  const hero = alt.find((f) => f.src === "/img/post-hero.jpg");
  assert.ok(hero, "post hero with alt=\"\" must fail");
  assert.equal(hero.page, "/blog/post");
  assert.equal(hero.problem, 'alt=""');
  const card = alt.find((f) => f.src === "/img/p1.jpg");
  assert.ok(card, "product card image with no alt must fail (next/image src decoded)");
  assert.equal(card.problem, "no alt attribute");
  assert.match(card.selector, /product-card/);
  assert.equal(alt.length, 2, `exactly the two bad images, got ${alt.map((f) => f.src)}`);
});

test("image alt: decorative images (aria-hidden ancestor, role=presentation, data-decorative) PASS; noscript, script and 1x1 pixels ignored", async () => {
  const r = await runChecks({ base: BAD, project: nextProject, recentDays: 0 });
  const srcs = [...r.fails, ...r.warns].map((f) => f.src).filter(Boolean);
  for (const s of ["/img/flourish.svg", "/img/divider.svg", "/img/hero-bg.jpg", "/img/sparkle.png", "https://px.example/p.gif", "/in-script.png", "https://px.example/t.gif"]) {
    assert.ok(!srcs.includes(s), `${s} must not be flagged`);
  }
  assert.ok(r.stats.decorativeExempt >= 4);
});

test("redirects: A -> B -> C (2 hops) FAILS", async () => {
  const r = await runChecks({ base: BAD, project: nextProject, recentDays: 0 });
  const a = r.fails.find((f) => f.check === "redirect-chain" && f.start === "/a");
  assert.ok(a, "/a must fail");
  assert.equal(a.hops, 2);
  assert.match(a.chain, /\/a -> 308 .*\/b -> 308 .*\/c \(200\)/);
});

test("redirects: trailing-slash variant that takes 2 hops FAILS; its slash-free form (1 hop) PASSES", async () => {
  const r = await runChecks({ base: BAD, project: nextProject, recentDays: 0 });
  const starts = r.fails.filter((f) => f.check === "redirect-chain").map((f) => f.start);
  assert.ok(starts.includes("/legacy/"), "/legacy/ -> /legacy -> /about must fail");
  assert.ok(!starts.includes("/legacy"), "/legacy is one hop");
  assert.ok(starts.includes("/feed/sample/"), "patterned source /feed/:slug sampled, slash form fails");
  assert.ok(!starts.includes("/feed/sample"));
});

test("redirects: a page whose slash form takes 2 hops FAILS as a slash variant", async () => {
  const r = await runChecks({ base: BAD, project: nextProject, recentDays: 0 });
  const c = r.fails.find((f) => f.check === "redirect-chain" && f.start === "/c/");
  assert.ok(c, "/c/ -> /c-old -> /c must fail");
  assert.equal(c.kind, "slash-variant");
});

test("redirects: a 1-hop redirect PASSES in both slash forms; page slash variants (1 hop) PASS", async () => {
  const r = await runChecks({ base: BAD, project: nextProject, recentDays: 0 });
  const starts = r.fails.filter((f) => f.check === "redirect-chain").map((f) => f.start);
  for (const s of ["/old-single", "/old-single/", "/about/", "/products/", "/two-in/", "/products"]) assert.ok(!starts.includes(s), `${s} must pass`);
  assert.ok(r.stats.slashVariantsTested >= 6);
});

test("inbound links: page with 2 internal pages linking in WARNS; page with 3 does not; slash-form links count", async () => {
  const r = await runChecks({ base: BAD, project: nextProject, recentDays: 0 });
  const low = r.warns.filter((w) => w.check === "low-inbound");
  const two = low.find((w) => w.page === "/two-in");
  assert.ok(two, "/two-in must warn");
  assert.equal(two.inbound, 2);
  assert.deepEqual(two.from.sort(), ["/about", "/products"]);
  assert.ok(!low.find((w) => w.page === "/three-in"), "/three-in has 3 and must not warn");
  assert.ok(!low.find((w) => w.page === "/products"), "/products/ links (one hop) still count for /products");
});

test("vercel.json is evaluated statically against a local server: slash form of a vercel.json source is a 2-hop chain", async () => {
  const r = await runChecks({ base: BAD, project: vercelProject, recentDays: 0 });
  const chains = r.fails.filter((f) => f.check === "redirect-chain");
  const vj = chains.find((f) => f.start === "/vj-old/");
  assert.ok(vj, "/vj-old/ -> /vj-old (server slash strip) -> /about (vercel.json) must fail");
  assert.match(vj.chain, /\[vercel\.json \/vj-old\]/);
  assert.ok(!chains.find((f) => f.start === "/vj-old"), "/vj-old is one hop");
  const hop = chains.find((f) => f.start === "/vj-hop/sample");
  assert.ok(hop && hop.hops === 3, "vercel.json rule into a 2-hop app chain = 3 hops");
  assert.ok(r.notes.some((n) => /evaluated statically/.test(n)));
});

test("catch-all: an SPA that answers 200 for every path is reported", async () => {
  const r = await runChecks({ base: SPA, project: nextProject, recentDays: 0 });
  assert.ok(r.catchAll);
  assert.ok(r.warns.find((w) => w.check === "catch-all-200"));
  const bad = await runChecks({ base: BAD, project: nextProject, recentDays: 0 });
  assert.ok(!bad.catchAll);
});

test("CLI exit codes: 1 with FAILs, 0 with warnings only, 0 in warn mode, 2 when the site cannot be reached", async () => {
  const bad = await cli(["--base", BAD, "--project", nextProject, "--recent-days", "0"]);
  assert.equal(bad.code, 1, bad.stdout);
  assert.match(bad.stdout, /RESULT: FAIL/);
  const good = await cli(["--base", GOOD, "--project", nextProject, "--recent-days", "0"]);
  assert.equal(good.code, 0, good.stdout);
  assert.match(good.stdout, /\[3\] pages with fewer than 3 .*: 1 WARN/);
  assert.match(good.stdout, /\/two-in  2 in/);
  assert.match(good.stdout, /RESULT: PASS/);
  const warnMode = await cli(["--base", BAD, "--project", nextProject, "--recent-days", "0", "--mode", "warn"]);
  assert.equal(warnMode.code, 0);
  assert.match(warnMode.stdout, /PASS \(warn mode\)/);
  const down = await cli(["--base", "http://localhost:1", "--project", nextProject, "--recent-days", "0"]);
  assert.equal(down.code, 2, "an unreachable site must never read as a pass");
});

test("baseline: known FAILs do not fail the run, a new one does", async () => {
  const os = await import("node:os");
  const fs = await import("node:fs");
  const f = path.join(os.tmpdir(), `sbc-baseline-${process.pid}.json`);
  await cli(["--base", BAD, "--project", nextProject, "--recent-days", "0", "--write-baseline", f]);
  const withBaseline = await cli(["--base", BAD, "--project", nextProject, "--recent-days", "0", "--baseline", f]);
  assert.equal(withBaseline.code, 0, withBaseline.stdout);
  assert.match(withBaseline.stdout, /known \(baseline\) failures, not blocking: \d+/);
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  j.fail_ids = j.fail_ids.filter((id) => id !== "redirect-chain|source (next routes-manifest)|/a");
  fs.writeFileSync(f, JSON.stringify(j));
  const regressed = await cli(["--base", BAD, "--project", nextProject, "--recent-days", "0", "--baseline", f]);
  assert.equal(regressed.code, 1);
  fs.unlinkSync(f);
});

test("rules: path-to-regexp sources compile, sample and substitute", () => {
  const { regex, names } = compileSource("/blog/:path*");
  assert.ok(regex.test("/blog") && regex.test("/blog/a/b") && !regex.test("/blogs"));
  assert.equal(applyDestination("/learn/:path*", names, regex.exec("/blog/a/b")), "/learn/a/b");
  assert.equal(samplePath("/old/:slug"), "/old/sample");
  assert.equal(samplePath("/(.*)\\.php"), "/sample.php");
  assert.equal(samplePath("/uncategorized/${from}"), null);
  assert.equal(samplePath("/loyalty{/:path}"), null);
  const e = vercelEdge({ trailingSlash: false, redirects: [{ source: "/x", destination: "/y", permanent: true }] });
  assert.deepEqual([e.resolve("/x/", "h").location, e.resolve("/x", "h").location], ["/x", "/y"]);
});

test("html scanner: ancestors, attributes without values, entities, raw text skipped", () => {
  const s = scan(`<div aria-hidden="true"><img src="a&amp;b.png" alt></div><script>"<a href='/nope'>"</script><a href=/yes>y</a>`);
  assert.equal(s.images[0].attrs.src, "a&b.png");
  assert.equal(s.images[0].attrs.alt, null);
  assert.equal(s.images[0].ancestors[0].attrs["aria-hidden"], "true");
  assert.deepEqual(s.links.map((l) => l.href), ["/yes"]);
});
