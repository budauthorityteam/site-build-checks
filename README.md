# site-build-checks

One zero-dependency Node script (Node 18.17 or newer) that checks a built site
before it ships. It crawls the running site (a local production server or a
deployed URL) and runs three checks:

| # | check | result |
|---|---|---|
| 1 | content or product image with `alt=""` or no `alt` | FAIL |
| 2 | redirect chain over one hop, including trailing-slash forms | FAIL |
| 3 | page with fewer than 3 distinct internal pages linking to it | WARN |

Exit codes: `0` pass or warnings only, `1` one or more FAILs, `2` the check
could not run (server did not start, homepage not 200, nothing crawled). A run
that could not see the site never reads as a pass.

## Run it

```sh
npm run build
node path/to/bin/site-build-checks.mjs --base http://localhost:4310 \
  --start "npx next start -p 4310" --project .
```

Against a deployed site (production or a preview URL):

```sh
node bin/site-build-checks.mjs --base https://example.com --project path/to/repo
```

Against a remote site the default pace is one request per second per site with
one request in flight, and a normal browser User-Agent. Only GET requests are
sent; forms are never submitted.

Options: `node bin/site-build-checks.mjs --help`. A repo can keep its settings
in `site-checks.config.json`:

```json
{
  "exclude": ["/stores"],
  "urls": ["/old-wordpress-page/"],
  "recentDays": 30,
  "maxPages": 500,
  "minInbound": 3,
  "baseline": ".site-checks-baseline.json",
  "mode": "fail"
}
```

## What gets crawled

1. `/`, then every URL in `/sitemap.xml` (and sitemaps named in `robots.txt`,
   including sitemap indexes).
2. Every internal `<a href>` found on crawled pages, up to `--max-pages`
   (default 500). Links written as absolute production URLs count as internal:
   the canonical host of the homepage, its www/apex twin and any `--site-host`.
3. Routes added in git in the last `--recent-days` days (default 30): any
   `app/**/page.*` or `pages/**` file with only static segments. New pages are
   checked even if nothing links to them yet, and are marked `NEW` in the
   inbound report.
4. Any `--url` / `urls` entries (legacy URLs from an old site, a GSC export).

If the page cap is reached the report says so: inbound counts are then lower
bounds.

## Check 1: image alt text

Every `<img>` in the server-rendered HTML is read, including `next/image`
output (the `/_next/image?url=` src is decoded so the report names the real
file).

**Decorative exemption. An image is decorative ONLY if it is explicitly marked:**

- `role="presentation"` or `role="none"` on the `<img>`, or
- `aria-hidden="true"` on the `<img>` or on any ancestor, or
- a `data-decorative` attribute on the `<img>` or on any ancestor.

An `alt=""` on its own is **not** a decorative mark. Many components write
`alt=""` by default, and that is how 80 product photos shipped with no alt
text. If an image really is decorative, say so with one of the marks above.

Everything else with an empty or missing alt is a content or product image:

- inside `<main>`, `<article>` or `role="main"`, or inside an element whose
  class names a product, card, tile, article, post, entry or prose block: FAIL;
- elsewhere (header, nav, footer chrome on a page that has a `<main>`): WARN as
  `image-alt-chrome`.

Not checked, by design:

- CSS background images (`background-image`, `image-set()`): out of scope; they
  have no alt attribute and must not carry content.
- Images inside `<noscript>`, `<template>` and `<script>` (not rendered as
  elements in a browser with scripts on).
- 1x1 tracking pixels (`width` and `height` both 1 or less).
- Images a client-side script inserts after load. The check reads the HTML the
  server sends, which for Next.js SSR/SSG is the full page.

Each FAIL names the page, the image src and a CSS-like selector. The summary
groups FAILs by selector, because one component usually produces them all.

## Check 2: redirect chains

Every redirect is followed by hand, one hop at a time (`redirect: "manual"`).
More than one hop before a non-redirect answer is a FAIL, as is a loop. Tested:

- every URL the crawl requested, as it was written in a link or the sitemap;
- the other slash form of every page reached (`/page` and `/page/`);
- every configured redirect source, in both slash forms. Patterned sources
  (`/blog/:slug`, `/old/(.*)`) are tested with a sample value;
- against a deployed https site only: `http://` and the www/apex twin host for
  the homepage and two pages, in both slash forms.

Where the redirect sources come from:

| source | how it is read |
|---|---|
| `next.config.*` `redirects()` | from `.next/routes-manifest.json` after `next build` (complete, includes maps imported from other files). Without a build, `source:` literals in `next.config.*` only |
| `middleware.ts` / `proxy.ts` | not parsed: it runs inside `next start`, so it is exercised by requesting every page and source |
| `vercel.json` `redirects`, `trailingSlash`, `cleanUrls` | **evaluated statically** when the base URL is local (see below); tested live when the base URL is a Vercel deployment |
| Cloudflare rules, registrar forwarding | only visible against the real domain |

**vercel.json and `next start`.** `next start` (and `vite preview`) never apply
`vercel.json`: those rules run at Vercel's edge. Testing them against a local
server would pass a chain that production has. So against a local base URL the
tool puts a static copy of the `vercel.json` rules in front of the server: each
request is matched against `trailingSlash`, `cleanUrls` and `redirects` first
(the order Vercel uses, case-sensitive and slash-strict like Vercel's
matcher), and only falls through to the server when no rule matches. A
`vercel.json` hop counts as a hop. Rules with `has`/`missing` conditions other
than `host` are skipped and counted in the notes. For an exact answer, run the
tool against the preview deployment instead (`--base https://<preview>`; a
preview behind Vercel Authentication needs a bypass token).

**SPA catch-all.** The tool requests a random path that cannot exist. If it
answers 200, the report warns `catch-all-200`: on such a site a missing page or
a broken redirect target looks like a working page, so redirect destinations
cannot be trusted to exist. If the homepage HTML holds fewer than 3 links the
report warns `client-rendered`: the link graph needs a renderer.

## Check 3: internal links in

The crawl builds the internal link graph. For each page it counts the distinct
other pages that link to it. Nav, header and footer links count: they are real
links. A link through a one-hop redirect counts for the page it lands on. Links
from a page to itself do not count. The homepage is not checked. A page found
only in the sitemap with no links to it is reported as an orphan with 0.

## Rollout controls

- `--mode warn` (or `"mode": "warn"`): FAILs are printed but the exit code is 0.
- `--write-baseline FILE` records today's FAIL ids; `--baseline FILE` reports
  them as known and fails only on new ones. Image ids are per selector, so a
  product grid that renders different products tomorrow keeps the same id;
  redirect ids are per start URL.
- In GitHub Actions the tool prints `::error`/`::warning` annotations and
  appends a table to the job summary.

## Tests

`node --test test/*.test.mjs` runs the checks against a known-bad fixture site
(`test/fixture/server.mjs`, which behaves like `next start`: it strips a
trailing slash before it reads the redirect map). Each check must FAIL or WARN
on the bad case and pass the good one.
