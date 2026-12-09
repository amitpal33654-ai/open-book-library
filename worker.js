const MAX_COMMENT_CHARS = 250;
let commentsTableReady = false;

async function ensureCommentsTable(env) {
  if (commentsTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS book_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, book_hash TEXT NOT NULL, comment_text TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  ).run();
  commentsTableReady = true;
}

async function makeBookHash(canonicalId) {
  const clean = String(canonicalId || "").trim().toLowerCase();
  const data = new TextEncoder().encode(clean);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .slice(0, 12)
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function escapeHtmlBasic(str) {
  return String(str).replace(/[&<>]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch]));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 0A. Fast Cloudflare Edge-Cached Open Library Cover Proxy
    if (url.pathname.startsWith("/api/cover/") && request.method === "GET") {
      const coverId = url.pathname.replace("/api/cover/", "").replace(/[^0-9]/g, "");
      if (!coverId) return new Response("Not found", { status: 404 });

      const cache = caches.default;
      const cacheKey = new Request(url.toString(), request);
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      const upstream = await fetch("https://covers.openlibrary.org/b/id/" + coverId + "-M.jpg?default=false", {
        redirect: "follow",
        cf: { cacheEverything: true, cacheTtl: 604800 }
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

    // 0B. Clean Dark-Mode Project Gutenberg Reader Proxy (Strictly Allowlisted)
    if (url.pathname === "/api/gutenberg-read" && request.method === "GET") {
      const targetRaw = url.searchParams.get("url") || "";
      let targetUrl;
      try {
        targetUrl = new URL(targetRaw);
      } catch (_) {
        return new Response("Invalid URL", { status: 400 });
      }
      const allowedHosts = ["www.gutenberg.org", "gutenberg.org"];
      if (targetUrl.protocol !== "https:" || !allowedHosts.includes(targetUrl.hostname.toLowerCase())) {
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
        if (!upstream.ok) {
          return new Response("Could not load Gutenberg content.", { status: 502 });
        }

        const ctype = (upstream.headers.get("Content-Type") || "").toLowerCase();
        const rawText = await upstream.text();
        const readerCss = `
          <style id="ob-reader-theme">
            html, body {
              background: #10131a !important;
              color: #e6edf3 !important;
              font-family: Georgia, "Times New Roman", serif !important;
              line-height: 1.75 !important;
              font-size: 18px !important;
              max-width: 780px !important;
              margin: 0 auto !important;
              padding: 20px 18px 60px !important;
            }
            a { color: #38bdf8 !important; }
            img { max-width: 100% !important; height: auto !important; border-radius: 6px; }
            pre { white-space: pre-wrap !important; word-wrap: break-word !important; font-family: Georgia, serif !important; font-size: 17px !important; line-height: 1.7 !important; }
            h1, h2, h3, h4 { color: #f8fafc !important; line-height: 1.3 !important; }
            hr { border: none; border-top: 1px solid #2a3140; margin: 24px 0; }
          </style>
        `;

        let finalHtml = "";
        if (ctype.includes("text/html") || /<html|<body|<p/i.test(rawText.slice(0, 600))) {
          const sanitized = rawText.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "");
          const baseTag = '<base href="' + targetUrl.toString().replace(/"/g, "&quot;") + '" target="_blank">';
          if (/<head[^>]*>/i.test(sanitized)) {
            finalHtml = sanitized.replace(/<head[^>]*>/i, m => m + baseTag + readerCss);
          } else {
            finalHtml = "<!DOCTYPE html><html><head><meta charset='UTF-8'>" + baseTag + readerCss + "</head><body>" + sanitized + "</body></html>";
          }
        } else {
          finalHtml = "<!DOCTYPE html><html><head><meta charset='UTF-8'>" + readerCss + "</head><body><pre>" + escapeHtmlBasic(rawText) + "</pre></body></html>";
        }

        const response = new Response(finalHtml, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=86400"
          }
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (_) {
        return new Response("Error loading Gutenberg book.", { status: 502 });
      }
    }

    // 1. Fetch existing metrics & comment counts
    if (url.pathname === "/api/metrics" && request.method === "POST") {
      try {
        const { ids = [] } = await request.json();
        const uniqueIds = [...new Set(ids.filter(Boolean))].slice(0, 60);
        if (!uniqueIds.length) return jsonResponse({ metrics: {} });

        const idToHash = {};
        const hashes = [];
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
          for (const row of cRes.results || []) {
            commentCounts[row.book_hash] = Number(row.cnt || 0);
          }
        } catch (_) {}

        const byHash = {};
        for (const row of results || []) {
          byHash[row.book_hash] = {
            likes: Number(row.likes || 0),
            dislikes: Number(row.dislikes || 0),
            reads: Number(row.reads || 0)
          };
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

    // 2. Like / Dislike
    if (url.pathname === "/api/react" && request.method === "POST") {
      try {
        const { canonicalId, action, prevVote } = await request.json();
        if (!canonicalId) return jsonResponse({ error: "Missing book id" }, 400);

        const bookHash = await makeBookHash(canonicalId);
        let likeDelta = 0;
        let dislikeDelta = 0;

        if (prevVote === "like") likeDelta -= 1;
        if (prevVote === "dislike") dislikeDelta -= 1;
        if (action === "like") likeDelta += 1;
        if (action === "dislike") dislikeDelta += 1;

        await env.DB.prepare(
          "INSERT INTO book_metrics (book_hash, likes, dislikes, reads, updated_at) VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP) ON CONFLICT(book_hash) DO UPDATE SET likes = MAX(0, book_metrics.likes + ?), dislikes = MAX(0, book_metrics.dislikes + ?), updated_at = CURRENT_TIMESTAMP"
        ).bind(bookHash, Math.max(0, likeDelta), Math.max(0, dislikeDelta), likeDelta, dislikeDelta).run();

        const row = await env.DB.prepare(
          "SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash = ?"
        ).bind(bookHash).first();

        return jsonResponse({ ok: true, metric: row });
      } catch (_) {
        return jsonResponse({ error: "Database error" }, 500);
      }
    }

    // 3. Read tracking
    if (url.pathname === "/api/read" && request.method === "POST") {
      try {
        const { canonicalId } = await request.json();
        if (!canonicalId) return jsonResponse({ error: "Missing book id" }, 400);

        const bookHash = await makeBookHash(canonicalId);
        await env.DB.prepare(
          "INSERT INTO book_metrics (book_hash, likes, dislikes, reads, updated_at) VALUES (?, 0, 0, 1, CURRENT_TIMESTAMP) ON CONFLICT(book_hash) DO UPDATE SET reads = book_metrics.reads + 1, updated_at = CURRENT_TIMESTAMP"
        ).bind(bookHash).run();

        const row = await env.DB.prepare(
          "SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash = ?"
        ).bind(bookHash).first();

        return jsonResponse({ ok: true, metric: row });
      } catch (_) {
        return jsonResponse({ error: "Database error" }, 500);
      }
    }

    // 4. Shared Comments (Auto-create table + 250 char limit)
    if (url.pathname === "/api/comments" && request.method === "POST") {
      try {
        await ensureCommentsTable(env);
        const { canonicalId, comment } = await request.json();
        if (!canonicalId) return jsonResponse({ ok: false, error: "Missing book id" }, 400);

        const bookHash = await makeBookHash(canonicalId);
        const cleanComment = typeof comment === "string"
          ? comment.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT_CHARS)
          : "";

        if (cleanComment) {
          await env.DB.prepare(
            "INSERT INTO book_comments (book_hash, comment_text) VALUES (?, ?)"
          ).bind(bookHash, cleanComment).run();
        }

        const { results } = await env.DB.prepare(
          "SELECT id, comment_text, created_at FROM book_comments WHERE book_hash = ? ORDER BY id DESC LIMIT 100"
        ).bind(bookHash).all();

        return jsonResponse({ ok: true, comments: results || [] });
      } catch (_) {
        return jsonResponse({ ok: false, error: "Database error while loading/saving comments" }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
