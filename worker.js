const MAX_COMMENT_CHARS = 250;
let commentsTableReady = false;
let seoTableReady = false;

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

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;

    // 0A. Robots.txt
    if (url.pathname === "/robots.txt" && request.method === "GET") {
      return new Response("User-agent: *\nAllow: /\nSitemap: " + origin + "/sitemap.xml\n", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" }
      });
    }

    // 0B. Dynamic Sitemap.xml
    if (url.pathname === "/sitemap.xml" && request.method === "GET") {
      let rows = [];
      try {
        await ensureSeoTable(env);
        const res = await env.DB.prepare("SELECT slug, updated_at FROM seo_books ORDER BY updated_at DESC LIMIT 1000").all();
        rows = res.results || [];
      } catch (_) {}

      const urls = ["<url><loc>" + escapeXml(origin + "/") + "</loc><changefreq>daily</changefreq><priority>1.0</priority></url>"];
      for (const r of rows) {
        if (!r.slug) continue;
        const lastmod = r.updated_at ? String(r.updated_at).slice(0, 10) : "";
        urls.push(
          "<url><loc>" + escapeXml(origin + "/book/" + encodeURIComponent(r.slug)) + "</loc>" +
          (lastmod ? "<lastmod>" + escapeXml(lastmod) + "</lastmod>" : "") +
          "<changefreq>weekly</changefreq><priority>0.8</priority></url>"
        );
      }

      const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls.join("\n") + "\n</urlset>";
      return new Response(xml, {
        status: 200,
        headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=1800" }
      });
    }

    // 0C. Dedicated Share & SEO Book Route (/book/:slug)
    if (url.pathname.startsWith("/book/") && request.method === "GET") {
      const slug = decodeURIComponent(url.pathname.replace(/^\/book\//, "").replace(/\/+$/, ""));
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
        try {
          await ensureSeoTable(env);
          const row = await env.DB.prepare(
            "SELECT slug, canonical_id, title, author, ia_id, g_id, cover_url, preferred_source FROM seo_books WHERE slug = ?"
          ).bind(slug).first();
          if (row) {
            bookMeta.id = bookMeta.id || row.canonical_id || "";
            bookMeta.title = bookMeta.title || row.title || "";
            bookMeta.author = bookMeta.author || row.author || "";
            bookMeta.iaId = bookMeta.iaId || row.ia_id || "";
            bookMeta.gId = bookMeta.gId || (row.g_id ? Number(row.g_id) : null);
            bookMeta.coverUrl = bookMeta.coverUrl || row.cover_url || "";
            bookMeta.src = bookMeta.src || row.preferred_source || "";
          }
        } catch (_) {}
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
          '<script>window.__DIRECT_BOOK__=' + safeJsonForScript(bookMeta) + ";</script>";

        // Strip static homepage tags so WhatsApp/Telegram/Google read the book-specific preview
        html = html
          .replace(/<title>[\s\S]*?<\/title>/i, "<title>" + escapeHtmlBasic(pageTitle) + "</title>")
          .replace(/<meta\s+name=["']description["'][^>]*>/gi, "")
          .replace(/<meta\s+property=["']og:(?:title|description|type|url|image)["'][^>]*>/gi, "")
          .replace(/<link\s+rel=["']canonical["'][^>]*>/gi, "")
          .replace("</head>", seoInject + "\n</head>");

        return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" }
        });
      } catch (_) {
        return env.ASSETS.fetch(new Request(new URL("/", request.url)));
      }
    }

    // 0D. Edge-Cached Open Library Cover Proxy
    if (url.pathname.startsWith("/api/cover/") && request.method === "GET") {
      const coverId = url.pathname.replace("/api/cover/", "").replace(/[^0-9]/g, "");
      if (!coverId) return new Response("Not found", { status: 404 });
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), request);
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      const upstream = await fetch("https://covers.openlibrary.org/b/id/" + coverId + "-M.jpg?default=false", {
        redirect: "follow", cf: { cacheEverything: true, cacheTtl: 604800 }
      });
      if (!upstream.ok) return new Response("Not found", { status: 404 });

      const response = new Response(upstream.body, {
        status: 200,
        headers: {
          "Content-Type": upstream.headers.get("Content-Type") || "image/jpeg",
          "Cache-Control": "public, max-age=604800, immutable"
        }
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // 0E. Dark-Mode Project Gutenberg Reader Proxy
    if (url.pathname === "/api/gutenberg-read" && request.method === "GET") {
      let targetUrl;
      try { targetUrl = new URL(url.searchParams.get("url") || ""); } catch (_) { return new Response("Invalid URL", { status: 400 }); }
      if (targetUrl.protocol !== "https:" || !["www.gutenberg.org", "gutenberg.org"].includes(targetUrl.hostname.toLowerCase())) {
        return new Response("Host not allowed", { status: 403 });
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
        if (!upstream.ok) return new Response("Could not load Gutenberg content.", { status: 502 });

        const ctype = (upstream.headers.get("Content-Type") || "").toLowerCase();
        const rawText = await upstream.text();
        const readerCss = `<style id="ob-reader-theme">html,body{background:#10131a!important;color:#e6edf3!important;font-family:Georgia,"Times New Roman",serif!important;line-height:1.75!important;font-size:18px!important;max-width:780px!important;margin:0 auto!important;padding:20px 18px 60px!important;}a{color:#38bdf8!important;}img{max-width:100%!important;height:auto!important;border-radius:6px;}pre{white-space:pre-wrap!important;word-wrap:break-word!important;font-family:Georgia,serif!important;font-size:17px!important;line-height:1.7!important;}h1,h2,h3,h4{color:#f8fafc!important;line-height:1.3!important;}hr{border:none;border-top:1px solid #2a3140;margin:24px 0;}</style>`;

        let finalHtml = "";
        if (ctype.includes("text/html") || /<html|<body|<p/i.test(rawText.slice(0, 600))) {
          const sanitized = rawText.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "");
          const baseTag = '<base href="' + targetUrl.toString().replace(/"/g, "&quot;") + '" target="_blank">';
          finalHtml = /<head[^>]*>/i.test(sanitized)
            ? sanitized.replace(/<head[^>]*>/i, m => m + baseTag + readerCss)
            : "<!DOCTYPE html><html><head><meta charset='UTF-8'>" + baseTag + readerCss + "</head><body>" + sanitized + "</body></html>";
        } else {
          finalHtml = "<!DOCTYPE html><html><head><meta charset='UTF-8'>" + readerCss + "</head><body><pre>" + escapeHtmlBasic(rawText) + "</pre></body></html>";
        }

        const response = new Response(finalHtml, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=86400" }
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (_) {
        return new Response("Error loading Gutenberg book.", { status: 502 });
      }
    }

    // 1. Index Book for SEO Sitemap & Clean Share URLs
    if (url.pathname === "/api/index-book" && request.method === "POST") {
      try {
        await ensureSeoTable(env);
        const body = await request.json();
        const canonicalId = String(body.canonicalId || "").trim();
        const title = String(body.title || "").trim().slice(0, 200);
        if (!canonicalId || !title) return jsonResponse({ ok: false }, 400);

        const slug = String(body.slug || "").trim() || makeSlug(title, canonicalId);
        const author = String(body.author || "").trim().slice(0, 120);
        const iaId = body.iaId ? String(body.iaId).trim().slice(0, 140) : null;
        const gId = body.gId ? Number(body.gId) : null;
        const coverUrl = body.coverUrl && !String(body.coverUrl).startsWith("data:") ? String(body.coverUrl).slice(0, 300) : "";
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

    // 3. Like / Dislike
    if (url.pathname === "/api/react" && request.method === "POST") {
      try {
        const { canonicalId, action, prevVote } = await request.json();
        if (!canonicalId) return jsonResponse({ error: "Missing book id" }, 400);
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

    // 4. Read tracking
    if (url.pathname === "/api/read" && request.method === "POST") {
      try {
        const { canonicalId } = await request.json();
        if (!canonicalId) return jsonResponse({ error: "Missing book id" }, 400);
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

    // 5. Shared Comments
    if (url.pathname === "/api/comments" && request.method === "POST") {
      try {
        await ensureCommentsTable(env);
        const { canonicalId, comment } = await request.json();
        if (!canonicalId) return jsonResponse({ ok: false, error: "Missing book id" }, 400);
        const bookHash = await makeBookHash(canonicalId);
        const cleanComment = typeof comment === "string" ? comment.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT_CHARS) : "";
        if (cleanComment) {
          await env.DB.prepare("INSERT INTO book_comments (book_hash, comment_text) VALUES (?, ?)").bind(bookHash, cleanComment).run();
        }
        const { results } = await env.DB.prepare("SELECT id, comment_text, created_at FROM book_comments WHERE book_hash = ? ORDER BY id DESC LIMIT 100").bind(bookHash).all();
        return jsonResponse({ ok: true, comments: results || [] });
      } catch (_) {
        return jsonResponse({ ok: false, error: "Database error" }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
