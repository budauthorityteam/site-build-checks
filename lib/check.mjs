// site-build-checks engine: crawl, then run the three checks.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { scan, selectorFor } from "./html.mjs";
import { loadVercelJson, vercelEdge, routesManifestSources, nextConfigLiteralSources, samplePath } from "./rules.mjs";

export const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FILE_EXT = /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|xml|txt|json|zip|mp4|webm|mov|mp3|css|js|mjs|map|woff2?|ttf|csv|docx?|xlsx?|pptx?|ics|vcf|rss|atom)$/i;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/;

const siteOf = (host) => host.replace(/^www\./, "");
const toggleSlash = (p) => (p === "/" ? null : p.endsWith("/") ? p.replace(/\/+$/, "") : p + "/");
export const pageKey = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p) || "/";

function createLimiter(delayMs) {
  const next = new Map();
  return async (host) => {
    if (!delayMs) return;
    const k = siteOf(host);
    const now = Date.now();
    const at = Math.max(now, next.get(k) || 0);
    next.set(k, at + delayMs);
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  };
}

export async function runChecks(opts) {
  const base = new URL(opts.base);
  const baseHost = base.host;
  const isLocal = LOCAL.test(base.hostname);
  const delay = opts.delay ?? (isLocal ? 0 : 1000);
  const concurrency = opts.concurrency ?? (isLocal ? 6 : 1);
  const cap = opts.maxPages ?? 500;
  const minInbound = opts.minInbound ?? 3;
  const exclude = (opts.exclude || []).map((x) => x.replace(/\/+$/, ""));
  const limit = createLimiter(delay);
  const notes = [];
  const fails = [];
  const warns = [];
  let requests = 0;

  // hosts that count as "this site" (links written as absolute production URLs)
  const siteHosts = new Set([baseHost, ...(opts.siteHosts || [])]);
  const isSiteHost = (h) => siteHosts.has(h) || siteHosts.has("www." + h) || siteHosts.has(h.replace(/^www\./, ""));
  const excluded = (p) => exclude.some((e) => p === e || p.startsWith(e + "/"));

  // vercel.json can only be evaluated statically when we are NOT talking to Vercel
  const vj = loadVercelJson(opts.project);
  const useStaticEdge = vj && !vj._error && (opts.vercelStatic ?? isLocal);
  const edge = useStaticEdge ? vercelEdge(vj) : null;
  if (vj && vj._error) notes.push(`vercel.json could not be parsed: ${vj._error}`);
  if (useStaticEdge) notes.push(`vercel.json redirects (${edge.rules.length}) evaluated statically in front of ${base.origin}`);

  async function fetchOnce(url, wantBody) {
    const u = new URL(url);
    await limit(u.host);
    requests++;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 30000);
    try {
      const r = await fetch(url, { redirect: "manual", headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8" }, signal: ctl.signal });
      const ct = r.headers.get("content-type") || "";
      const body = wantBody && r.status === 200 && ct.includes("html") ? await r.text() : (await r.arrayBuffer().catch(() => null), null);
      return { status: r.status, location: r.headers.get("location"), contentType: ct, robotsHeader: r.headers.get("x-robots-tag"), body };
    } catch (e) {
      return { status: 0, error: String(e.cause?.code || e.name || e) };
    } finally { clearTimeout(t); }
  }

  /** Follow a URL hop by hop. Each 3xx (static vercel.json or real) is one hop. */
  async function follow(url, wantBody = true) {
    const hops = [];
    const seen = new Set();
    let cur = url;
    for (let k = 0; k < 10; k++) {
      const u = new URL(cur);
      if (seen.has(cur)) return { hops, loop: true, final: { url: cur, status: 0 } };
      seen.add(cur);
      if (!isSiteHost(u.host) && k > 0) return { hops, external: true, final: { url: cur, status: null } };
      let res = null;
      if (edge && u.host === baseHost) {
        const hit = edge.resolve(u.pathname, u.host);
        if (hit) res = { status: hit.status, location: hit.location, rule: hit.rule };
      }
      if (!res) res = await fetchOnce(cur, wantBody);
      if (res.status >= 300 && res.status < 400 && res.location) {
        const next = new URL(res.location, cur);
        // a redirect to a production-domain URL while testing locally: map it back
        if (isLocal && isSiteHost(next.host) && next.host !== baseHost && opts.mapSiteHosts !== false) { next.protocol = base.protocol; next.host = baseHost; }
        hops.push({ status: res.status, from: cur, to: next.href, rule: res.rule });
        cur = next.href;
        continue;
      }
      return { hops, final: { url: cur, ...res } };
    }
    return { hops, tooMany: true, final: { url: cur, status: 0 } };
  }

  const shortUrl = (s) => { try { const u = new URL(s); return u.host === baseHost ? u.pathname + u.search : u.href; } catch { return s; } };
  const chainText = (f) => [shortUrl(f.hops[0]?.from), ...f.hops.map((h) => `${h.status} ${shortUrl(h.to)}${h.rule ? ` [${h.rule}]` : ""}`)].join(" -> ") + (f.final?.status ? ` (${f.final.status})` : "");

  // ---------- seed URLs ----------
  const toBase = (href, from) => {
    let u;
    try { u = new URL(href, from); } catch { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    if (!isSiteHost(u.host)) return null;
    u.protocol = base.protocol; u.host = baseHost; u.hash = "";
    return u;
  };

  const seeds = [];
  const newRoutes = new Set();
  if (opts.project && opts.recentDays) {
    for (const r of recentRoutes(opts.project, opts.recentDays)) { newRoutes.add(pageKey(r)); seeds.push(r); }
    notes.push(`routes added in the last ${opts.recentDays} days: ${[...newRoutes].join(", ") || "none"}`);
  }
  for (const u of opts.urls || []) seeds.push(u);

  // homepage first, then the sitemap
  const home = await follow(new URL("/", base).href);
  if (home.final.status !== 200 || !home.final.body) {
    return { error: `homepage did not answer 200 HTML (status ${home.final.status}${home.final.error ? " " + home.final.error : ""}) at ${base.origin}`, notes, requests };
  }
  const homeScan = scan(home.final.body);
  if (homeScan.meta.canonical) { try { const h = new URL(homeScan.meta.canonical).host; siteHosts.add(h); siteHosts.add(h.startsWith("www.") ? h.slice(4) : "www." + h); } catch {} }

  const sitemapUrls = await readSitemaps();
  async function readSitemaps() {
    const found = [];
    const queue = [new URL("/sitemap.xml", base).href];
    const robots = await fetchOnce(new URL("/robots.txt", base).href, false);
    if (robots.status === 200) {
      const rt = await (await fetch(new URL("/robots.txt", base).href, { headers: { "user-agent": UA } })).text().catch(() => "");
      requests++;
      for (const m of rt.matchAll(/^\s*sitemap:\s*(\S+)/gim)) { const u = toBase(m[1], base.href); if (u && !queue.includes(u.href)) queue.push(u.href); }
    }
    const done = new Set();
    while (queue.length && done.size < 20) {
      const sm = queue.shift();
      if (done.has(sm)) continue;
      done.add(sm);
      await limit(new URL(sm).host);
      requests++;
      let xml = "";
      try { const r = await fetch(sm, { headers: { "user-agent": UA } }); if (r.ok) xml = await r.text(); } catch {}
      const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
      if (/<sitemapindex/i.test(xml)) { for (const l of locs) { const u = toBase(l, sm); if (u) queue.push(u.href); } }
      else for (const l of locs) { const u = toBase(l, sm); if (u) found.push(u.pathname + u.search); }
    }
    return found;
  }
  if (!sitemapUrls.length) notes.push("no sitemap URLs found (looked at /sitemap.xml and robots.txt)");
  const sitemapKeys = new Set(sitemapUrls.map((p) => pageKey(p.split("?")[0])));

  // ---------- crawl ----------
  const pages = new Map(); // key -> {path, status, scan, robots}
  const resolved = new Map(); // url-as-written (path+search) -> final key | null
  const edges = []; // [fromKey, writtenPath]
  const chainFails = new Map(); // start path -> follow result
  const queued = new Set();
  const queue = [];
  const enqueue = (p, origin) => {
    const u = toBase(p, base.href);
    if (!u) return;
    const k = u.pathname + u.search;
    if (excluded(u.pathname) || FILE_EXT.test(u.pathname) || queued.has(k)) return;
    queued.add(k);
    queue.push({ path: k, origin });
  };
  enqueue("/", "home");
  for (const s of seeds) enqueue(s, "seed");
  for (const s of sitemapUrls) enqueue(s, "sitemap");

  function recordPage(k, final, sc, origin) {
    pages.set(k, { path: new URL(final.url).pathname, scan: sc, robots: sc.meta.robots || final.robotsHeader || "", origin });
    for (const l of sc.links) {
      const u = toBase(l.href, final.url);
      if (!u || FILE_EXT.test(u.pathname)) continue;
      edges.push([k, u.pathname + u.search]);
      if (pages.size + queue.length < cap * 4) enqueue(u.pathname + u.search, "link");
    }
  }

  let capped = false;
  let inflight = 0;
  async function worker() {
    while (queue.length || inflight) {
      if (!queue.length) { await new Promise((r) => setTimeout(r, 20)); continue; }
      if (pages.size >= cap) { capped = true; break; }
      const item = queue.shift();
      inflight++;
      try { await visit(item); } finally { inflight--; }
    }
  }
  async function visit(item) {
    {
      const f = item.path === "/" ? home : await follow(new URL(item.path, base).href);
      const fin = f.final;
      let key = null;
      if (!f.external && fin.status === 200 && fin.url) {
        const fu = new URL(fin.url);
        key = pageKey(fu.pathname) + (opts.keepQuery ? fu.search : "");
        if (!pages.has(key) && fin.body) recordPage(key, fin, scan(fin.body), item.origin);
      }
      resolved.set(item.path, key);
      if (f.hops.length > 1 || f.loop || f.tooMany) chainFails.set(item.path, { f, via: item.origin });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (capped) notes.push(`page cap of ${cap} reached: inbound counts are lower bounds and some pages were not visited`);

  // ---------- check 1: images ----------
  let imgCount = 0, decorativeCount = 0, pixelCount = 0;
  const altBySelector = new Map();
  for (const [key, pg] of pages) {
    for (const im of pg.scan.images) {
      imgCount++;
      const a = im.attrs;
      const hasAlt = "alt" in a;
      if (hasAlt && (a.alt ?? "").trim() !== "") continue;
      const chain = [...im.ancestors, { tag: "img", attrs: a }];
      const decorative = chain.some((x) => x.attrs["aria-hidden"] === "true" || "data-decorative" in x.attrs) || ["presentation", "none"].includes((a.role || "").toLowerCase());
      if (decorative) { decorativeCount++; continue; }
      const w = parseInt(a.width, 10), h = parseInt(a.height, 10);
      if (w <= 1 && h <= 1) { pixelCount++; continue; }
      const tags = im.ancestors.map((x) => x.tag);
      const classes = im.ancestors.map((x) => x.attrs.class || "").join(" ");
      const inContent = tags.includes("main") || tags.includes("article") || im.ancestors.some((x) => x.attrs.role === "main") ||
        /(^|[\s_-])(product|card|tile|article|post|entry|prose)([\s_-]|$)/i.test(classes) ||
        (!pg.scan.meta.hasMain && !tags.some((t) => ["header", "nav", "footer"].includes(t)));
      const src = imgSrc(a);
      const selector = selectorFor(im.ancestors);
      const finding = { check: "image-alt", page: pg.path, src, selector, problem: hasAlt ? 'alt=""' : "no alt attribute", id: `image-alt|${selector}` };
      if (inContent) {
        fails.push(finding);
        const g = altBySelector.get(selector) || { selector, count: 0, pages: new Set(), example: src };
        g.count++; g.pages.add(pg.path); altBySelector.set(selector, g);
      } else warns.push({ ...finding, check: "image-alt-chrome" });
    }
  }

  // ---------- check 2: redirects ----------
  const redirectFindings = [];
  const pushChain = (startPath, f, kind) => {
    redirectFindings.push({ check: "redirect-chain", kind, start: startPath, hops: f.hops.length, chain: chainText(f), id: `redirect-chain|${kind}|${startPath}`, loop: !!f.loop });
  };
  for (const [p, { f, via }] of chainFails) pushChain(p, f, via === "link" ? "linked-url" : via);

  // slash and no-slash form of every page we reached
  const tested = new Set(chainFails.keys());
  let variantCount = 0;
  const variantJobs = [];
  for (const [, pg] of pages) {
    const v = toggleSlash(pg.path);
    if (!v || tested.has(v)) continue;
    tested.add(v);
    variantJobs.push(v);
  }
  // redirect sources declared in config, both slash forms
  let sources = [];
  const rm = routesManifestSources(opts.project, opts.routesManifest);
  if (rm) { sources.push(...rm.map((s) => ["next routes-manifest", s])); notes.push(`next redirects read from routes-manifest.json: ${rm.length}`); }
  else {
    const lit = nextConfigLiteralSources(opts.project);
    if (lit && lit.length) { sources.push(...lit.map((s) => ["next.config literal", s])); notes.push(`next.config redirects read as literals (no build found): ${lit.length}; map files imported by next.config are NOT read without a build`); }
  }
  if (vj && !vj._error) sources.push(...(vj.redirects || []).filter((r) => !(r.has || []).some((h) => h.type !== "host")).map((r) => ["vercel.json", r.source]));
  if (edge && edge.skipped.length) notes.push(`vercel.json rules with non-host has/missing conditions not evaluated: ${edge.skipped.length}`);
  let unsampled = 0;
  const sourceJobs = [];
  for (const [origin, s] of sources) {
    const p = samplePath(s);
    if (!p) { unsampled++; continue; }
    if (excluded(p)) continue;
    for (const form of [p, toggleSlash(p)]) {
      if (!form || tested.has(form)) continue;
      tested.add(form);
      sourceJobs.push([form, origin]);
    }
  }
  if (unsampled) notes.push(`${unsampled} redirect sources use patterns this tool cannot sample; not tested`);
  let landsOn404 = [];
  const runJobs = async (jobs, fn) => {
    const q = jobs.slice();
    await Promise.all(Array.from({ length: concurrency }, async () => { while (q.length) await fn(q.shift()); }));
  };
  await runJobs(variantJobs, async (v) => {
    variantCount++;
    const f = await follow(new URL(v, base).href, false);
    if (f.hops.length > 1 || f.loop || f.tooMany) pushChain(v, f, "slash-variant");
  });
  await runJobs(sourceJobs, async ([form, origin]) => {
    const f = await follow(new URL(form, base).href, false);
    if (f.hops.length > 1 || f.loop || f.tooMany) pushChain(form, f, `source (${origin})`);
    else if (f.hops.length === 1 && f.final.status === 404) landsOn404.push(`${form} -> ${shortUrl(f.final.url)}`);
  });

  // host variants: only meaningful against the real domain
  const hostFindings = [];
  if (!isLocal && opts.hostChecks !== false && base.protocol === "https:") {
    const alt = base.hostname.startsWith("www.") ? base.hostname.slice(4) : "www." + base.hostname;
    const samples = ["/", ...[...pages.values()].map((p) => p.path).filter((p) => p !== "/").slice(0, 2)];
    for (const p of samples) {
      const forms = [p, toggleSlash(p)].filter(Boolean);
      for (const form of forms) {
        for (const origin of [`http://${base.hostname}`, `http://${alt}`, `https://${alt}`]) {
          const f = await follow(origin + form, false);
          if (f.final.status === 0 && !f.hops.length) continue; // host does not resolve
          if (f.hops.length > 1) hostFindings.push({ check: "redirect-chain", kind: "host-variant", start: origin + form, hops: f.hops.length, chain: chainText(f), id: `redirect-chain|host|${origin.replace(/^https?:\/\//, "")}${form}` });
        }
      }
    }
  }
  if (landsOn404.length) warns.push(...landsOn404.map((s) => ({ check: "redirect-to-404", detail: s, id: `redirect-to-404|${s}` })));

  // SPA catch-all probe
  const probe = await follow(new URL(`/__site-build-checks-probe-${Date.now().toString(36)}`, base).href, false);
  const catchAll = probe.final.status === 200;
  if (catchAll) warns.push({ check: "catch-all-200", detail: "an unknown path answers 200: a missing page or broken redirect will look like a working page", id: "catch-all-200" });
  if (homeScan.links.length < 3) warns.push({ check: "client-rendered", detail: `homepage HTML holds ${homeScan.links.length} links: the site renders in the browser, so the link graph below is incomplete`, id: "client-rendered" });

  // ---------- check 3: inbound links ----------
  const inbound = new Map([...pages.keys()].map((k) => [k, new Set()]));
  for (const [from, written] of edges) {
    let to = resolved.has(written) ? resolved.get(written) : pageKey(written.split("?")[0]);
    if (!to || to === from || !inbound.has(to)) continue;
    inbound.get(to).add(from);
  }
  const lowInbound = [];
  for (const [k, set] of inbound) {
    if (k === "/" || excluded(k)) continue;
    if (set.size < minInbound) lowInbound.push({ check: "low-inbound", page: k, inbound: set.size, from: [...set].slice(0, 5), new: newRoutes.has(k), inSitemap: sitemapKeys.has(k), id: `low-inbound|${k}` });
  }
  lowInbound.sort((a, b) => a.inbound - b.inbound || a.page.localeCompare(b.page));
  warns.push(...lowInbound);

  const allRedirectFails = [...redirectFindings, ...hostFindings];
  if (opts.hostVariantsAsWarn) warns.push(...hostFindings.map((h) => ({ ...h, check: "redirect-chain-host" })));
  const redirectFailList = opts.hostVariantsAsWarn ? redirectFindings : allRedirectFails;
  fails.push(...redirectFailList);

  // ---------- baseline and mode ----------
  const known = [];
  let baseline = null;
  if (opts.baseline && fs.existsSync(opts.baseline)) baseline = new Set(JSON.parse(fs.readFileSync(opts.baseline, "utf8")).fail_ids || []);
  let newFails = fails;
  if (baseline) { newFails = fails.filter((f) => !baseline.has(f.id)); known.push(...fails.filter((f) => baseline.has(f.id))); }
  if (opts.writeBaseline) fs.writeFileSync(opts.writeBaseline, JSON.stringify({ generated: new Date().toISOString(), base: base.origin, fail_ids: [...new Set(fails.map((f) => f.id))].sort() }, null, 2) + "\n");

  if (!pages.size) return { error: "no pages were crawled", notes, requests };

  return {
    base: base.origin,
    mode: opts.mode || "fail",
    stats: { pages: pages.size, sitemapUrls: sitemapUrls.length, images: imgCount, decorativeExempt: decorativeCount, trackingPixels: pixelCount, slashVariantsTested: variantCount, redirectSourcesTested: sourceJobs.length, requests, capped },
    fails: newFails,
    known,
    warns,
    groups: { altBySelector: [...altBySelector.values()].map((g) => ({ ...g, pages: [...g.pages] })).sort((a, b) => b.count - a.count) },
    catchAll,
    notes,
  };
}

function imgSrc(a) {
  let s = a.src || a["data-src"] || (a.srcset || "").split(/\s+/)[0] || "";
  const m = /\/_next\/image\?url=([^&]+)/.exec(s);
  if (m) { try { s = decodeURIComponent(m[1]); } catch {} }
  return s.length > 140 ? s.slice(0, 137) + "..." : s;
}

/** App Router / Pages Router page files added in the last N days -> URL paths (static segments only). */
export function recentRoutes(projectDir, days) {
  let out = "";
  try {
    out = execFileSync("git", ["-C", projectDir, "log", `--since=${days} days ago`, "--diff-filter=A", "--name-only", "--pretty=format:"], { encoding: "utf8" });
  } catch { return []; }
  const routes = new Set();
  for (const f of out.split("\n").map((s) => s.trim()).filter(Boolean)) {
    let m = /^(?:src\/)?app\/(.*?)\/?page\.(?:tsx|jsx|ts|js|mdx)$/.exec(f) || /^(?:src\/)?app\/()page\.(?:tsx|jsx|ts|js|mdx)$/.exec(f);
    let segs;
    if (m) segs = m[1].split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@"));
    else if ((m = /^(?:src\/)?pages\/(.*)\.(?:tsx|jsx|ts|js|mdx)$/.exec(f)) && !/^(api\/|_)/.test(m[1])) segs = m[1].replace(/(^|\/)index$/, "").split("/").filter(Boolean);
    else continue;
    if (segs.some((s) => s.startsWith("["))) continue;
    routes.add("/" + segs.join("/"));
  }
  return [...routes];
}
