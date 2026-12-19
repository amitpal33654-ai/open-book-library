const MAX_COMMENT_CHARS = 250;
let metricsTableReady = false;
let commentsTableReady = false;
let seoTableReady = false;

// Lightweight per-isolate sliding-window rate limiter (zero D1 write cost)
const rateBuckets = new Map();

function checkRateLimit(key, limit, windowMs) {
  const now = Date.now();
  if (rateBuckets.size > 2000) {
    for (const [k, arr] of rateBuckets.entries()) {
      const fresh = arr.filter(t => now - t < windowMs);
      if (fresh.length) rateBuckets.set(k, fresh);
      else rateBuckets.delete(k);
    }
  }
  const existing = (rateBuckets.get(key) || []).filter(t => now - t < windowMs);
  if (existing.length >= limit) {
    rateBuckets.set(key, existing);
    return false;
  }
  existing.push(now);
  rateBuckets.set(key, existing);
  return true;
}

function getClientIp(request) {
  return request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
}

function hasSpamLink(text) {
  return /(https?:\/\/|www\.|[a-z0-9-]+\.(com|in|net|org|xyz|io|me|ly|co|info|biz|ru|cn|tk|top)\b)/i.test(String(text || ""));
}

function isValidCoverUrl(urlStr) {
  const s = String(urlStr || "").trim();
  if (!s) return true;
  if (/^\/api\/cover\/[0-9]{1,12}$/.test(s)) return true;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "covers.openlibrary.org" || h === "archive.org" || h === "www.gutenberg.org" || h === "gutenberg.org";
  } catch (_) {
    return false;
  }
}

// Curated public-domain starter shelf so /sitemap.xml & /book/:slug never cold-start empty
const STARTER_SEO_BOOKS = [
  {
    slug: "bhagavad-gita-song-celestial-2388",
    canonical_id: "gutenberg:2388",
    title: "The Song Celestial; Or, Bhagavad-Gita",
    author: "Edwin Arnold",
    ia_id: null,
    g_id: 2388,
    cover_url: "https://www.gutenberg.org/cache/epub/2388/pg2388.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "gitanjali-rabindranath-tagore-7164",
    canonical_id: "gutenberg:7164",
    title: "Gitanjali",
    author: "Rabindranath Tagore",
    ia_id: null,
    g_id: 7164,
    cover_url: "https://www.gutenberg.org/cache/epub/7164/pg7164.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "on-the-origin-of-species-2009",
    canonical_id: "gutenberg:2009",
    title: "On the Origin of Species",
    author: "Charles Darwin",
    ia_id: null,
    g_id: 2009,
    cover_url: "https://www.gutenberg.org/cache/epub/2009/pg2009.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "pride-and-prejudice-1342",
    canonical_id: "gutenberg:1342",
    title: "Pride and Prejudice",
    author: "Jane Austen",
    ia_id: null,
    g_id: 1342,
    cover_url: "https://www.gutenberg.org/cache/epub/1342/pg1342.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "frankenstein-mary-shelley-84",
    canonical_id: "gutenberg:84",
    title: "Frankenstein; Or, The Modern Prometheus",
    author: "Mary Wollstonecraft Shelley",
    ia_id: null,
    g_id: 84,
    cover_url: "https://www.gutenberg.org/cache/epub/84/pg84.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "adventures-of-sherlock-holmes-1661",
    canonical_id: "gutenberg:1661",
    title: "The Adventures of Sherlock Holmes",
    author: "Arthur Conan Doyle",
    ia_id: null,
    g_id: 1661,
    cover_url: "https://www.gutenberg.org/cache/epub/1661/pg1661.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "alices-adventures-in-wonderland-11",
    canonical_id: "gutenberg:11",
    title: "Alice's Adventures in Wonderland",
    author: "Lewis Carroll",
    ia_id: null,
    g_id: 11,
    cover_url: "https://www.gutenberg.org/cache/epub/11/pg11.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "moby-dick-herman-melville-2701",
    canonical_id: "gutenberg:2701",
    title: "Moby-Dick; Or, The Whale",
    author: "Herman Melville",
    ia_id: null,
    g_id: 2701,
    cover_url: "https://www.gutenberg.org/cache/epub/2701/pg2701.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  }
];

const STARTER_BY_SLUG = new Map(STARTER_SEO_BOOKS.map(b => [b.slug, b]));

async function ensureMetricsTable(env) {
  if (metricsTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS book_metrics (book_hash TEXT PRIMARY KEY, likes INTEGER DEFAULT 0, dislikes INTEGER DEFAULT 0, reads INTEGER DEFAULT 0, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  ).run();
  metricsTableReady = true;
}

async function ensureCommentsTable(env) {
  if (commentsTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS book_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, book_hash TEXT NOT NULL, comment_text TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  ).run();
  commentsTableReady = true;
}

async function ensureSeoTable(env) {
  if (seoTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS seo_books (slug TEXT PRIMARY KEY, canonical_id TEXT NOT NULL, title TEXT NOT NULL, author TEXT, ia_id TEXT, g_id INTEGER, cover_url TEXT, preferred_source TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  ).run();
  seoTableReady = true;
}

async function makeBookHash(canonicalId) {
  const clean = String(canonicalId || "").trim().toLowerCase();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(clean));
  return Array.from(new Uint8Array(digest)).slice(0, 12).map(b => b.toString(16).padStart(2, "0")).join("");
}

function makeSlug(title, fallbackId) {
  const base = String(title || "").toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 56);
  const suffix = String(fallbackId || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(-8);
  return (base || "open-book") + (suffix ? "-" + suffix : "");
}

function slugToReadableTitle(slug) {
  return String(slug || "").replace(/-(?=[^-]*\d)[a-z0-9]{4,10}$/i, "").replace(/-/g, " ").replace(/\s+/g, " ").trim();
}

function securityHeaders(extra = {}, isHtml = false) {
  const base = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin"
  };
  if (isHtml) {
    base["X-Frame-Options"] = "SAMEORIGIN";
    base["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()";
  }
  return Object.assign(base, extra);
}

function jsonResponse(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: securityHeaders(
      Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, extra),
      false
    )
  });
}

function escapeHtmlBasic(str) {
  return String(str || "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function escapeXml(str) {
  return String(str || "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[ch]));
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function sanitizeGutenbergHtml(rawHtml) {
  return String(rawHtml || "")
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript\s*:/gi, "blocked:");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    const isReadMethod = request.method === "GET" || request.method === "HEAD";

    // 0A. Robots.txt (GET & HEAD)
    if (url.pathname === "/robots.txt" && isReadMethod) {
      const txt = "User-agent: *\nAllow: /\nSitemap: " + origin + "/sitemap.xml\n";
      return new Response(request.method === "HEAD" ? null : txt, {
        status: 200,
        headers: securityHeaders({
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600"
        })
      });
    }

    // 0B. Dynamic Sitemap.xml with Starter Shelf cold-start fallback (GET & HEAD)
    if (url.pathname === "/sitemap.xml" && isReadMethod) {
      let dbRows = [];
      try {
        await ensureSeoTable(env);
        const res = await env.DB.prepare("SELECT slug, updated_at FROM seo_books ORDER BY updated_at DESC LIMIT 1000").all();
        dbRows = res.results || [];
      } catch (_) {}

      const seenSlugs = new Set();
      const urls = [
        "<url><loc>" + escapeXml(origin + "/") + "</loc><changefreq>daily</changefreq><priority>1.0</priority></url>"
      ];

      const pushEntry = (slug, updatedAt) => {
        const cleanSlug = String(slug || "").trim();
        if (!cleanSlug || seenSlugs.has(cleanSlug)) return;
        seenSlugs.add(cleanSlug);
        const lastmod = updatedAt ? String(updatedAt).slice(0, 10) : "";
        urls.push(
          "<url><loc>" + escapeXml(origin + "/book/" + encodeURIComponent(cleanSlug)) + "</loc>" +
          (lastmod ? "<lastmod>" + escapeXml(lastmod) + "</lastmod>" : "") +
          "<changefreq>weekly</changefreq><priority>0.8</priority></url>"
        );
      };

      for (const r of dbRows) pushEntry(r.slug, r.updated_at);
      for (const s of STARTER_SEO_BOOKS) pushEntry(s.slug, s.updated_at);

      const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls.join("\n") + "\n</urlset>";
      return new Response(request.method === "HEAD" ? null : xml, {
        status: 200,
        headers: securityHeaders({
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=1800"
        })
      });
    }

    // 0C. Dedicated Share & SEO Book Route (/book/:slug)
    if (url.pathname.startsWith("/book/") && request.method === "GET") {
      const slug = decodeURIComponent(url.pathname.replace(/^\/book\//, "").replace(/\/+$/, ""));
      const userCountry = String((request.cf && request.cf.country) || "").toUpperCase();
      let bookMeta = {
        slug,
        id: url.searchParams.get("id") || "",
        title: url.searchParams.get("t") || "",
        author: url.searchParams.get("a") || "",
        iaId: url.searchParams.get("ia") || "",
        gId: Number(url.searchParams.get("g") || 0) || null,
        src: url.searchParams.get("src") || "",
        coverUrl: url.searchParams.get("c") || ""
      };

      if (slug) {
        let row = null;
        try {
          await ensureSeoTable(env);
          row = await env.DB.prepare(
            "SELECT slug, canonical_id, title, author, ia_id, g_id, cover_url, preferred_source FROM seo_books WHERE slug = ?"
          ).bind(slug).first();
        } catch (_) {}

        if (!row && STARTER_BY_SLUG.has(slug)) row = STARTER_BY_SLUG.get(slug);

        if (row) {
          bookMeta.id = bookMeta.id || row.canonical_id || "";
          bookMeta.title = bookMeta.title || row.title || "";
          bookMeta.author = bookMeta.author || row.author || "";
          bookMeta.iaId = bookMeta.iaId || row.ia_id || "";
          bookMeta.gId = bookMeta.gId || (row.g_id ? Number(row.g_id) : null);
          bookMeta.coverUrl = bookMeta.coverUrl || row.cover_url || "";
          bookMeta.src = bookMeta.src || row.preferred_source || "";
        }
      }

      const displayTitle = bookMeta.title || slugToReadableTitle(slug);
      try {
        const assetRes = await env.ASSETS.fetch(new Request(new URL("/", request.url)));
        let html = await assetRes.text();
        const pageTitle = displayTitle
          ? displayTitle + (bookMeta.author ? " by " + bookMeta.author : "") + " — Read Free | OpenBook Feed"
          : "Read Free Book — OpenBook Feed";
        const desc = displayTitle
          ? "Read and download " + displayTitle + (bookMeta.author ? " by " + bookMeta.author : "") + " free online on OpenBook Feed."
          : "Read and download free open-access books online on OpenBook Feed.";
        const canonicalUrl = origin + "/book/" + encodeURIComponent(slug);
        const ogImg = bookMeta.coverUrl && /^https?:\/\//i.test(bookMeta.coverUrl)
          ? bookMeta.coverUrl
          : (bookMeta.coverUrl && bookMeta.coverUrl.startsWith("/") ? origin + bookMeta.coverUrl : "");

        const ldJson = {
          "@context": "https://schema.org",
          "@type": "Book",
          name: displayTitle || "Open Access Book",
          author: bookMeta.author ? { "@type": "Person", name: bookMeta.author } : undefined,
          url: canonicalUrl,
          image: ogImg || undefined,
          isAccessibleForFree: true
        };

        const seoInject =
          '<meta name="description" content="' + escapeHtmlBasic(desc) + '" />' +
          '<link rel="canonical" href="' + escapeHtmlBasic(canonicalUrl) + '" />' +
          '<meta property="og:type" content="book" />' +
          '<meta property="og:title" content="' + escapeHtmlBasic(pageTitle) + '" />' +
          '<meta property="og:description" content="' + escapeHtmlBasic(desc) + '" />' +
          '<meta property="og:url" content="' + escapeHtmlBasic(canonicalUrl) + '" />' +
          (ogImg ? '<meta property="og:image" content="' + escapeHtmlBasic(ogImg) + '" />' : "") +
          '<meta name="twitter:card" content="' + (ogImg ? "summary_large_image" : "summary") + '" />' +
          '<meta name="twitter:title" content="' + escapeHtmlBasic(pageTitle) + '" />' +
          '<meta name="twitter:description" content="' + escapeHtmlBasic(desc) + '" />' +
          (ogImg ? '<meta name="twitter:image" content="' + escapeHtmlBasic(ogImg) + '" />' : "") +
          '<script type="application/ld+json">' + safeJsonForScript(ldJson) + "</script>" +
          "<script>window.__USER_COUNTRY__=" + safeJsonForScript(userCountry) + ";window.__DIRECT_BOOK__=" + safeJsonForScript(bookMeta) + ";</script>";

        html = html
          .replace(/<title>[\s\S]*?<\/title>/i, "<title>" + escapeHtmlBasic(pageTitle) + "</title>")
          .replace(/<meta\s+name=["']description["'][^>]*>/gi, "")
          .replace(/<meta\s+property=["']og:(?:title|description|type|url|image)["'][^>]*>/gi, "")
          .replace(/<link\s+rel=["']canonical["'][^>]*>/gi, "")
          .replace("</head>", seoInject + "\n</head>");

        return new Response(html, {
          status: 200,
          headers: securityHeaders({
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "private, max-age=300",
            "Vary": "CF-IPCountry"
          }, true)
        });
      } catch (_) {
        return env.ASSETS.fetch(new Request(new URL("/", request.url)));
      }
    }

    // 0D. Edge-Cached Open Library Cover Proxy (validated image response + security headers)
    if (url.pathname.startsWith("/api/cover/") && request.method === "GET") {
      const coverId = url.pathname.replace("/api/cover/", "").replace(/[^0-9]/g, "");
      if (!coverId || coverId.length > 12) {
        return new Response("Not found", { status: 404, headers: securityHeaders({ "Cache-Control": "public, max-age=600" }) });
      }
      const cache = caches.default;
      const cacheKey = new Request(origin + "/api/cover/" + coverId, { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      try {
        const upstream = await fetch("https://covers.openlibrary.org/b/id/" + coverId + "-M.jpg?default=false", {
          redirect: "follow",
          cf: { cacheEverything: true, cacheTtl: 604800 }
        });
        const imgType = (upstream.headers.get("Content-Type") || "").toLowerCase();
        if (!upstream.ok || !imgType.startsWith("image/")) {
          return new Response("Not found", { status: 404, headers: securityHeaders({ "Cache-Control": "public, max-age=600" }) });
        }

        const response = new Response(upstream.body, {
          status: 200,
          headers: securityHeaders({
            "Content-Type": imgType,
            "Cache-Control": "public, max-age=604800, immutable"
          })
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (_) {
        return new Response("Cover unavailable", { status: 502, headers: securityHeaders({ "Cache-Control": "no-store" }) });
      }
    }

    // 0E. Dark-Mode Project Gutenberg Reader Proxy (hardened CSP + sanitizer)
    if (url.pathname === "/api/gutenberg-read" && request.method === "GET") {
      let targetUrl;
      try { targetUrl = new URL(url.searchParams.get("url") || ""); } catch (_) { return new Response("Invalid URL", { status: 400, headers: securityHeaders() }); }
      if (targetUrl.protocol !== "https:" || !["www.gutenberg.org", "gutenberg.org"].includes(targetUrl.hostname.toLowerCase())) {
        return new Response("Host not allowed", { status: 403, headers: securityHeaders() });
      }

      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      try {
        const upstream = await fetch(targetUrl.toString(), {
          redirect: "follow",
          headers: { "User-Agent": "OpenBookFeed/2.0 (Open Access Digital Library)" },
          cf: { cacheEverything: true, cacheTtl: 86400 }
        });
        if (!upstream.ok) return new Response("Could not load Gutenberg content.", { status: 502, headers: securityHeaders() });

        const ctype = (upstream.headers.get("Content-Type") || "").toLowerCase();
        const rawText = await upstream.text();
        const readerCss = `<style id="ob-reader-theme">html,body{background:#10131a!important;color:#e6edf3!important;font-family:Georgia,"Times New Roman",serif!important;line-height:1.75!important;font-size:18px!important;max-width:780px!important;margin:0 auto!important;padding:20px 18px 60px!important;}a{color:#38bdf8!important;}img{max-width:100%!important;height:auto!important;border-radius:6px;}pre{white-space:pre-wrap!important;word-wrap:break-word!important;font-family:Georgia,serif!important;font-size:17px!important;line-height:1.7!important;}h1,h2,h3,h4{color:#f8fafc!important;line-height:1.3!important;}hr{border:none;border-top:1px solid #2a3140;margin:24px 0;}</style>`;

        let finalHtml = "";
        if (ctype.includes("text/html") || /<html|<body|<p/i.test(rawText.slice(0, 600))) {
          const sanitized = sanitizeGutenbergHtml(rawText);
          const baseTag = '<base href="' + targetUrl.toString().replace(/"/g, "&quot;") + '" target="_blank">';
          finalHtml = /<head[^>]*>/i.test(sanitized)
            ? sanitized.replace(/<head[^>]*>/i, m => m + baseTag + readerCss)
            : "<!DOCTYPE html><html><head><meta charset='UTF-8'>" + baseTag + readerCss + "</head><body>" + sanitized + "</body></html>";
        } else {
          finalHtml = "<!DOCTYPE html><html><head><meta charset='UTF-8'>" + readerCss + "</head><body><pre>" + escapeHtmlBasic(rawText) + "</pre></body></html>";
        }

        const response = new Response(finalHtml, {
          status: 200,
          headers: securityHeaders({
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=86400",
            "Content-Security-Policy": "sandbox allow-same-origin; default-src 'none'; img-src https: data:; style-src 'unsafe-inline';"
          })
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (_) {
        return new Response("Error loading Gutenberg book.", { status: 502, headers: securityHeaders() });
      }
    }

    // 1. Index Book for SEO Sitemap & Clean Share URLs (strict validation + rate limit)
    if (url.pathname === "/api/index-book" && request.method === "POST") {
      const ip = getClientIp(request);
      if (!checkRateLimit("idx:" + ip, 15, 60000)) {
        return jsonResponse({ ok: false, error: "Rate limit exceeded." }, 429);
      }
      try {
        await ensureSeoTable(env);
        const body = await request.json();
        const canonicalId = String(body.canonicalId || "").trim();
        const title = String(body.title || "").replace(/\s+/g, " ").trim().slice(0, 200);
        if (!canonicalId || canonicalId.length > 160 || !/^(?:\/works\/|\/books\/|archive:|gutenberg:|ol-)/i.test(canonicalId)) {
          return jsonResponse({ ok: false, error: "Invalid canonicalId" }, 400);
        }
        if (title.length < 2 || hasSpamLink(title)) {
          return jsonResponse({ ok: false, error: "Invalid title" }, 400);
        }

        const rawIa = body.iaId ? String(body.iaId).trim() : "";
        const iaId = /^[a-zA-Z0-9._-]{2,140}$/.test(rawIa) ? rawIa : null;
        const rawG = Number(body.gId || 0);
        const gId = Number.isInteger(rawG) && rawG > 0 && rawG < 10000000 ? rawG : null;

        // Require at least one verified external reader ID to prevent SEO spam injection
        if (!iaId && !gId) {
          return jsonResponse({ ok: false, error: "Valid Archive or Gutenberg ID required" }, 400);
        }

        const rawSlug = String(body.slug || "").trim().toLowerCase();
        const slug = /^[a-z0-9-]{2,80}$/.test(rawSlug) ? rawSlug : makeSlug(title, canonicalId);
        const author = String(body.author || "").replace(/\s+/g, " ").trim().slice(0, 120);
        const rawCover = String(body.coverUrl || "").trim().slice(0, 300);
        const coverUrl = isValidCoverUrl(rawCover) ? rawCover : "";
        const pref = body.preferredSource === "gutenberg" ? "gutenberg" : "archive";

        await env.DB.prepare(
          "INSERT INTO seo_books (slug, canonical_id, title, author, ia_id, g_id, cover_url, preferred_source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(slug) DO UPDATE SET title = excluded.title, author = COALESCE(NULLIF(excluded.author,''), seo_books.author), ia_id = COALESCE(excluded.ia_id, seo_books.ia_id), g_id = COALESCE(excluded.g_id, seo_books.g_id), cover_url = COALESCE(NULLIF(excluded.cover_url,''), seo_books.cover_url), preferred_source = excluded.preferred_source, updated_at = CURRENT_TIMESTAMP"
        ).bind(slug, canonicalId, title, author, iaId, gId, coverUrl, pref).run();

        return jsonResponse({ ok: true, slug });
      } catch (_) {
        return jsonResponse({ ok: false }, 200);
      }
    }

    // 2. Fetch existing metrics & comment counts
    if (url.pathname === "/api/metrics" && request.method === "POST") {
      try {
        await ensureMetricsTable(env);
        const { ids = [] } = await request.json();
        const uniqueIds = [...new Set(ids.filter(Boolean))].slice(0, 60);
        if (!uniqueIds.length) return jsonResponse({ metrics: {} });

        const idToHash = {}, hashes = [];
        for (const id of uniqueIds) {
          const h = await makeBookHash(id);
          idToHash[id] = h;
          hashes.push(h);
        }

        const placeholders = hashes.map(() => "?").join(",");
        const { results } = await env.DB.prepare(
          "SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash IN (" + placeholders + ")"
        ).bind(...hashes).all();

        const commentCounts = {};
        try {
          await ensureCommentsTable(env);
          const cRes = await env.DB.prepare(
            "SELECT book_hash, COUNT(*) as cnt FROM book_comments WHERE book_hash IN (" + placeholders + ") GROUP BY book_hash"
          ).bind(...hashes).all();
          for (const row of cRes.results || []) commentCounts[row.book_hash] = Number(row.cnt || 0);
        } catch (_) {}

        const byHash = {};
        for (const row of results || []) {
          byHash[row.book_hash] = { likes: Number(row.likes || 0), dislikes: Number(row.dislikes || 0), reads: Number(row.reads || 0) };
        }

        const metrics = {};
        for (const id of uniqueIds) {
          const h = idToHash[id];
          if (byHash[h] || commentCounts[h]) {
            metrics[id] = {
              hash: h,
              likes: byHash[h] ? byHash[h].likes : 0,
              dislikes: byHash[h] ? byHash[h].dislikes : 0,
              reads: byHash[h] ? byHash[h].reads : 0,
              commentsCount: commentCounts[h] || 0
            };
          }
        }
        return jsonResponse({ metrics });
      } catch (_) {
        return jsonResponse({ metrics: {} }, 200);
      }
    }

    // 3. Like / Dislike (rate limited)
    if (url.pathname === "/api/react" && request.method === "POST") {
      const ip = getClientIp(request);
      if (!checkRateLimit("react:" + ip, 30, 60000)) {
        return jsonResponse({ error: "Too many requests. Thoda ruk kar try karein." }, 429);
      }
      try {
        await ensureMetricsTable(env);
        const { canonicalId, action, prevVote } = await request.json();
        if (!canonicalId || String(canonicalId).length > 160) return jsonResponse({ error: "Missing book id" }, 400);
        const bookHash = await makeBookHash(canonicalId);
        let likeDelta = 0, dislikeDelta = 0;
        if (prevVote === "like") likeDelta -= 1;
        if (prevVote === "dislike") dislikeDelta -= 1;
        if (action === "like") likeDelta += 1;
        if (action === "dislike") dislikeDelta += 1;

        await env.DB.prepare(
          "INSERT INTO book_metrics (book_hash, likes, dislikes, reads, updated_at) VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP) ON CONFLICT(book_hash) DO UPDATE SET likes = MAX(0, book_metrics.likes + ?), dislikes = MAX(0, book_metrics.dislikes + ?), updated_at = CURRENT_TIMESTAMP"
        ).bind(bookHash, Math.max(0, likeDelta), Math.max(0, dislikeDelta), likeDelta, dislikeDelta).run();

        const row = await env.DB.prepare("SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash = ?").bind(bookHash).first();
        return jsonResponse({ ok: true, metric: row });
      } catch (_) {
        return jsonResponse({ error: "Database error" }, 500);
      }
    }

    // 4. Read tracking (rate limited)
    if (url.pathname === "/api/read" && request.method === "POST") {
      const ip = getClientIp(request);
      if (!checkRateLimit("read:" + ip, 30, 60000)) {
        return jsonResponse({ ok: false, error: "Rate limited" }, 429);
      }
      try {
        await ensureMetricsTable(env);
        const { canonicalId } = await request.json();
        if (!canonicalId || String(canonicalId).length > 160) return jsonResponse({ error: "Missing book id" }, 400);
        const bookHash = await makeBookHash(canonicalId);
        await env.DB.prepare(
          "INSERT INTO book_metrics (book_hash, likes, dislikes, reads, updated_at) VALUES (?, 0, 0, 1, CURRENT_TIMESTAMP) ON CONFLICT(book_hash) DO UPDATE SET reads = book_metrics.reads + 1, updated_at = CURRENT_TIMESTAMP"
        ).bind(bookHash).run();
        const row = await env.DB.prepare("SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash = ?").bind(bookHash).first();
        return jsonResponse({ ok: true, metric: row });
      } catch (_) {
        return jsonResponse({ error: "Database error" }, 500);
      }
    }

    // 5. Shared Comments (link/spam filter + IP rate limit)
    if (url.pathname === "/api/comments" && request.method === "POST") {
      const ip = getClientIp(request);
      try {
        await ensureCommentsTable(env);
        const { canonicalId, comment } = await request.json();
        if (!canonicalId || String(canonicalId).length > 160) {
          return jsonResponse({ ok: false, error: "Missing book id" }, 400);
        }

        const bookHash = await makeBookHash(canonicalId);
        const cleanComment = typeof comment === "string" ? comment.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT_CHARS) : "";

        if (cleanComment) {
          if (!checkRateLimit("cmt_post:" + ip, 5, 60000)) {
            return jsonResponse({ ok: false, error: "Bahut zyada comments! Kripya 1 minute ruk kar post karein." }, 429);
          }
          if (cleanComment.length < 2) {
            return jsonResponse({ ok: false, error: "Comment bahut chhota hai." }, 400);
          }
          if (hasSpamLink(cleanComment)) {
            return jsonResponse({ ok: false, error: "Comments mein website links allowed nahi hain." }, 400);
          }
          if (/(.)\1{9,}/.test(cleanComment)) {
            return jsonResponse({ ok: false, error: "Spam ya repeated characters allowed nahi hain." }, 400);
          }

          // Prevent accidental identical duplicate spam on the same book
          const latest = await env.DB.prepare(
            "SELECT comment_text FROM book_comments WHERE book_hash = ? ORDER BY id DESC LIMIT 1"
          ).bind(bookHash).first();
          if (latest && String(latest.comment_text || "").toLowerCase() === cleanComment.toLowerCase()) {
            return jsonResponse({ ok: false, error: "Yahi comment abhi post ho chuka hai." }, 409);
          }

          await env.DB.prepare("INSERT INTO book_comments (book_hash, comment_text) VALUES (?, ?)").bind(bookHash, cleanComment).run();
        } else if (!checkRateLimit("cmt_get:" + ip, 45, 60000)) {
          return jsonResponse({ ok: false, error: "Too many requests." }, 429);
        }

        const { results } = await env.DB.prepare(
          "SELECT id, comment_text, created_at FROM book_comments WHERE book_hash = ? ORDER BY id DESC LIMIT 100"
        ).bind(bookHash).all();
        return jsonResponse({ ok: true, comments: results || [] });
      } catch (_) {
        return jsonResponse({ ok: false, error: "Database error" }, 500);
      }
    }

    // 6. Homepage HTML with Cloudflare Edge country detection & balanced private caching
    if ((url.pathname === "/" || url.pathname === "/index.html") && request.method === "GET") {
      try {
        const assetRes = await env.ASSETS.fetch(request);
        const ctype = (assetRes.headers.get("Content-Type") || "").toLowerCase();
        if (ctype.includes("text/html")) {
          const userCountry = String((request.cf && request.cf.country) || "").toUpperCase();
          let html = await assetRes.text();
          html = html.replace(
            "</head>",
            "<script>window.__USER_COUNTRY__=" + safeJsonForScript(userCountry) + ";</script>\n</head>"
          );
          return new Response(html, {
            status: assetRes.status,
            headers: securityHeaders({
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "private, max-age=300",
              "Vary": "CF-IPCountry"
            }, true)
          });
        }
        return assetRes;
      } catch (_) {
        return env.ASSETS.fetch(request);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
