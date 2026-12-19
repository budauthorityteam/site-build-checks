// Known-bad fixture site. Behaves like `next start` does: a trailing slash is
// stripped with a 308 BEFORE the redirect map is read, so a legacy URL with a
// slash takes two hops unless it is answered in "middleware" first.
//
// FIXTURE_MODE=bad   (default) every defect present
// FIXTURE_MODE=good  images and redirects fixed; /two-in still has 2 links in
// FIXTURE_MODE=spa   like bad, plus unknown paths answer 200 (SPA catch-all)
import http from "node:http";

export function createFixture(mode = process.env.FIXTURE_MODE || "bad") {
  const good = mode === "good";
  const nav = `<header><nav><a href="/">Home</a> <a href="/about">About</a> <a href="/products">Products</a> <a href="/blog/post">Blog</a> <a href="/c">C</a></nav>
  <img src="/img/logo.png" alt="Fixture Co"></header>`;
  const foot = `<footer><a href="/about">About</a> <a href="/products/">Products (slash form)</a></footer>`;
  const doc = (title, main) => `<!doctype html><html><head><title>${title}</title><link rel="canonical" href="https://fixture.example${title === "home" ? "/" : "/" + title}"></head><body>${nav}<main>${main}</main>${foot}
  <noscript><img src="https://px.example/p.gif" alt=""></noscript>
  <script>var s = '<img src="/in-script.png">';</script></body></html>`;

  const pages = {
    "/": doc("home", `<h1>Home</h1><a href="/three-in">three</a>
      <img src="/img/hero-bg.jpg" alt="" role="presentation">`),
    "/about": doc("about", `<h1>About</h1><a href="/two-in">two</a> <a href="/three-in">three</a>`),
    "/products": doc("products", `<h1>Products</h1><a href="/two-in">two</a> <a href="/three-in">three</a>
      <div class="grid"><div class="product-card"><a href="/c"><img src="/_next/image?url=%2Fimg%2Fp1.jpg&amp;w=640&amp;q=75" ${good ? 'alt="Blue Dream 3.5g"' : ""} width="300" height="300"></a><h3>Blue Dream</h3></div></div>`),
    "/blog/post": doc("blog/post", `<article><h1>Post</h1>
      <img src="/img/post-hero.jpg" alt="${good ? "The shop counter at opening" : ""}">
      <span aria-hidden="true"><img src="/img/flourish.svg" alt=""></span>
      <img src="/img/divider.svg" alt="" role="presentation">
      <img src="/img/chart.png" alt="Sales by month">
      <img src="https://px.example/t.gif" width="1" height="1">
      <div data-decorative><img src="/img/sparkle.png"></div></article>`),
    "/two-in": doc("two-in", `<h1>Two in</h1>`),
    "/three-in": doc("three-in", `<h1>Three in</h1>`),
    "/c": doc("c", `<h1>C</h1>`),
  };

  // answered in one hop with or without a slash (the "middleware" fix)
  const oneHop = { "/old-single": "/about", ...(good ? { "/legacy": "/about", "/a": "/c", "/b": "/c", "/vj-old": "/about" } : {}) };
  // read only after the slash strip (Next's redirects())
  const map = good ? { "/a": "/c", "/b": "/c", "/legacy": "/about" } : { "/a": "/b", "/b": "/c", "/legacy": "/about" };

  return http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const p = u.pathname;
    const go = (loc) => { res.writeHead(308, { location: loc }); res.end(); };
    const bare = p.length > 1 ? p.replace(/\/+$/, "") : p;
    if (oneHop[bare]) return go(oneHop[bare]);
    // a page whose slash form detours through an old alias: /c/ -> /c-old -> /c
    if (!good && p === "/c/") return go("/c-old");
    if (!good && p === "/c-old") return go("/c");
    if (good && /^\/feed\/[^/]+\/?$/.test(p)) return go("/blog/post");
    if (p.length > 1 && p.endsWith("/")) return go(bare);
    if (map[p]) return go(map[p]);
    if (/^\/feed\/[^/]+$/.test(p)) return go("/blog/post");
    if (p === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      return res.end(`<?xml version="1.0"?><urlset><url><loc>https://fixture.example/</loc></url><url><loc>https://fixture.example/two-in</loc></url><url><loc>https://fixture.example/three-in</loc></url></urlset>`);
    }
    if (p === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("User-agent: *\nAllow: /\n"); }
    if (pages[p]) { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(pages[p]); }
    if (mode === "spa") { res.writeHead(200, { "content-type": "text/html" }); return res.end(pages["/"]); }
    res.writeHead(404, { "content-type": "text/html" });
    res.end("<!doctype html><title>404</title><h1>Not found</h1>");
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 4399);
  createFixture().listen(port, () => console.log(`fixture (${process.env.FIXTURE_MODE || "bad"}) on http://localhost:${port}`));
}
