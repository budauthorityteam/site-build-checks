// A small, tolerant HTML scanner. Zero dependencies.
// It walks the server-rendered HTML once, keeps a stack of open elements, and
// reports every <img> (with its ancestors) and every <a href>/<area href>.
// Content inside script, style, noscript, template, textarea and title is
// skipped: it is not rendered as elements in a scripting browser.

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "noscript", "template", "textarea", "title", "xmp", "iframe"]);

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

function parseAttrs(src) {
  const attrs = {};
  const re = /([^\s=\/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(src))) {
    const name = m[1].toLowerCase();
    if (name in attrs) continue;
    const v = m[2] ?? m[3] ?? m[4];
    attrs[name] = v === undefined ? null : decodeEntities(v); // null = present with no value
  }
  return attrs;
}

/**
 * scan(html) -> { images: [{attrs, ancestors}], links: [{href, attrs, ancestors}], meta }
 * ancestors: array of {tag, attrs} from <html> down to the parent.
 */
export function scan(html) {
  const images = [];
  const links = [];
  const meta = { canonical: null, robots: null, hasMain: false, title: null, baseHref: null };
  const stack = [];
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (html[lt + 1] === "/") {
      const end = html.indexOf(">", lt);
      const name = html.slice(lt + 2, end === -1 ? n : end).trim().toLowerCase();
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].tag === name) { stack.length = k; break; }
      }
      i = end === -1 ? n : end + 1;
      continue;
    }
    const nm = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, lt + 64));
    if (!nm) { i = lt + 1; continue; }
    const tag = nm[1].toLowerCase();
    // find the end of the tag, respecting quoted attribute values
    let j = lt + nm[0].length;
    let q = null;
    for (; j < n; j++) {
      const c = html[j];
      if (q) { if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === ">") break;
    }
    const raw = html.slice(lt + nm[0].length, j);
    const selfClose = raw.trimEnd().endsWith("/");
    const attrs = parseAttrs(selfClose ? raw.trimEnd().slice(0, -1) : raw);
    i = j + 1;

    if (tag === "img") images.push({ attrs, ancestors: stack.slice() });
    else if ((tag === "a" || tag === "area") && attrs.href != null) links.push({ href: attrs.href, attrs, ancestors: stack.slice() });
    else if (tag === "link" && /(^|\s)canonical(\s|$)/i.test(attrs.rel || "") && !meta.canonical) meta.canonical = attrs.href;
    else if (tag === "meta" && (attrs.name || "").toLowerCase() === "robots") meta.robots = attrs.content;
    else if (tag === "base" && attrs.href) meta.baseHref = attrs.href;
    if (tag === "main" || attrs.role === "main") meta.hasMain = true;

    if (RAW.has(tag)) {
      const close = html.toLowerCase().indexOf(`</${tag}`, i);
      if (tag === "title" && close !== -1) meta.title = decodeEntities(html.slice(i, close)).trim();
      i = close === -1 ? n : close;
      continue;
    }
    if (!VOID.has(tag) && !selfClose) stack.push({ tag, attrs });
  }
  return { images, links, meta };
}

/** A short, stable CSS-like path: the last few ancestors with id or two classes. */
export function selectorFor(ancestors, leaf = "img") {
  const parts = [];
  for (const a of ancestors) {
    if (a.tag === "html" || a.tag === "body") continue;
    let s = a.tag;
    if (a.attrs.id && !/^[:_]|\d{3,}/.test(a.attrs.id)) s += `#${a.attrs.id}`;
    else if (a.attrs.class) {
      const cls = a.attrs.class.split(/\s+/).filter((c) => c && /^[a-z][\w-]*$/i.test(c) && c.length < 30).slice(0, 2);
      if (cls.length) s += "." + cls.join(".");
    }
    parts.push(s);
  }
  return [...parts.slice(-4), leaf].join(" > ");
}
