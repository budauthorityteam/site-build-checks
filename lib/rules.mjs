// Redirect rule sources: vercel.json (evaluated statically), Next's built
// routes-manifest.json, and a best-effort literal read of next.config.*.
import fs from "node:fs";
import path from "node:path";

/** Compile a Vercel / Next style source pattern (path-to-regexp flavour) to a RegExp. */
export function compileSource(source) {
  let re = "";
  const names = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === ":") {
      const m = /^:([A-Za-z0-9_]+)(\((?:[^()]|\([^()]*\))*\))?([*+?])?/.exec(source.slice(i));
      if (m) {
        names.push(m[1]);
        const inner = m[2] ? m[2].slice(1, -1) : null;
        const mod = m[3] || "";
        if (mod === "*" || mod === "+") {
          // /:path* also matches zero segments: make the preceding slash optional
          const body = inner ?? "[^/]+(?:/[^/]+)*";
          if (mod === "*" && re.endsWith("\\/")) { re = re.slice(0, -2) + `(?:\\/(${body}))?`; }
          else re += `(${body})`;
        } else if (mod === "?") {
          if (re.endsWith("\\/")) re = re.slice(0, -2) + `(?:\\/(${inner ?? "[^/]+"}))?`;
          else re += `(${inner ?? "[^/]+"})?`;
        } else re += `(${inner ?? "[^/]+"})`;
        i += m[0].length;
        continue;
      }
    }
    if (c === "(") {
      // raw regex group, copy through to the matching paren
      let depth = 0, j = i;
      for (; j < source.length; j++) {
        if (source[j] === "\\") { j++; continue; }
        if (source[j] === "(") depth++;
        else if (source[j] === ")") { depth--; if (depth === 0) break; }
      }
      names.push(String(names.length));
      re += source.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "\\" && i + 1 < source.length) { re += "\\" + source[i + 1]; i += 2; continue; }
    if (c === "*" ) { re += "(.*)"; names.push(String(names.length)); i++; continue; }
    re += c.replace(/[.+?^${}|[\]\\\/]/g, "\\$&");
    i++;
  }
  return { regex: new RegExp(`^${re}$`), names };
}

export function applyDestination(dest, names, match) {
  let out = dest;
  names.forEach((name, k) => {
    const v = match[k + 1] ?? "";
    out = out.replace(new RegExp(`:${name}(?![A-Za-z0-9_])[*+?]?`, "g"), v);
    out = out.replace(new RegExp(`\\$${k + 1}(?!\\d)`, "g"), v);
  });
  return out.replace(/([^:])\/\/+/g, "$1/");
}

/** A concrete sample path that the pattern matches, or null. */
export function samplePath(source) {
  // template literals read from next.config (`${x}`) and path-to-regexp v8
  // optional groups ({/:x}) cannot be sampled reliably: skip, never guess
  if (/\$\{|[{}]/.test(source)) return null;
  const { regex } = compileSource(source);
  const tries = ["sample", "1", "a", "sample-page"];
  for (const t of tries) {
    let p = source
      .replace(/:([A-Za-z0-9_]+)(\((?:[^()]|\([^()]*\))*\))?[*+?]?/g, t)
      .replace(/\((?:[^()]|\([^()]*\))*\)[*+?]?/g, t)
      .replace(/\*/g, t)
      .replace(/\\(.)/g, "$1");
    if (regex.test(p)) return p;
  }
  return null;
}

export function loadVercelJson(projectDir) {
  const f = projectDir && path.join(projectDir, "vercel.json");
  if (!f || !fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return { _error: String(e) }; }
}

/** Compile vercel.json into a static edge: (pathname, host) -> {status, location} | null */
export function vercelEdge(vj) {
  if (!vj || vj._error) return null;
  const rules = (vj.redirects || []).map((r) => ({ ...r, ...compileSource(r.source) }));
  const skipped = [];
  return {
    rules,
    skipped,
    trailingSlash: vj.trailingSlash,
    resolve(pathname, host) {
      // trailingSlash runs before user redirects on Vercel
      const last = pathname.split("/").pop();
      const isFile = /\.[a-z0-9]{1,5}$/i.test(last);
      if (vj.trailingSlash === true && pathname !== "/" && !pathname.endsWith("/") && !isFile)
        return { status: 308, location: pathname + "/", rule: "vercel.json trailingSlash:true" };
      if (vj.trailingSlash === false && pathname !== "/" && pathname.endsWith("/"))
        return { status: 308, location: pathname.replace(/\/+$/, ""), rule: "vercel.json trailingSlash:false" };
      if (vj.cleanUrls && /\.html$/.test(pathname))
        return { status: 308, location: pathname.replace(/(index)?\.html$/, ""), rule: "vercel.json cleanUrls" };
      for (const r of rules) {
        if (r.has || r.missing) {
          const hostOnly = [...(r.has || [])].every((h) => h.type === "host") && !(r.missing || []).length;
          if (!hostOnly) { if (!skipped.includes(r.source)) skipped.push(r.source); continue; }
          if (!(r.has || []).every((h) => new RegExp(`^${h.value}$`).test(host))) continue;
        }
        const m = r.regex.exec(pathname);
        if (!m) continue;
        const status = r.statusCode || (r.permanent === false ? 307 : 308);
        return { status, location: applyDestination(r.destination, r.names, m), rule: `vercel.json ${r.source}` };
      }
      return null;
    },
  };
}

/** Redirect sources from a built Next app (.next/routes-manifest.json). */
export function routesManifestSources(projectDir, explicit) {
  const f = explicit || (projectDir && path.join(projectDir, ".next", "routes-manifest.json"));
  if (!f || !fs.existsSync(f)) return null;
  const m = JSON.parse(fs.readFileSync(f, "utf8"));
  return (m.redirects || []).filter((r) => !r.internal && !r.has && !r.missing).map((r) => r.source);
}

/** Literal `source:` strings inside the redirects() block of next.config.* (no build needed). */
export function nextConfigLiteralSources(projectDir) {
  if (!projectDir) return null;
  const f = ["next.config.mjs", "next.config.js", "next.config.ts", "next.config.cjs"].map((x) => path.join(projectDir, x)).find((x) => fs.existsSync(x));
  if (!f) return null;
  const txt = fs.readFileSync(f, "utf8");
  const at = txt.search(/redirects\s*(\(|:)/);
  if (at === -1) return [];
  // take the block up to the next top-level async function or the end of the object
  const rest = txt.slice(at);
  const stop = rest.slice(10).search(/\n\s*(async\s+)?(rewrites|headers|webpack|images|experimental)\s*[(:]/);
  const block = stop === -1 ? rest : rest.slice(0, stop + 10);
  return [...block.matchAll(/source\s*:\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1]);
}
