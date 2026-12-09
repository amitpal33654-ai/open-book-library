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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Fast Cloudflare Edge-Cached Cover Proxy
    if (url.pathname.startsWith("/api/cover/") && request.method === "GET") {
      const coverId = url.pathname.replace("/api/cover/", "").replace(/[^0-9]/g, "");
      if (!coverId) return new Response("Not found", { status: 404 });

      const cache = caches.default;
      const cacheKey = new Request(url.toString(), request);
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      const upstream = await fetch(`https://covers.openlibrary.org/b/id/${coverId}-M.jpg?default=false`, {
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

    // 1. Fetch existing metrics for visible books (does NOT create new hashes)
    if (url.pathname === "/api/metrics" && request.method === "POST") {
      try {
        const { ids = [] } = await request.json();
        const uniqueIds = [...new Set(ids.filter(Boolean))].slice(0, 40);
        if (!uniqueIds.length) return jsonResponse({ metrics: {} });

        const idToHash = {};
        const hashes = [];
        for (const id of uniqueIds) {
          const h = await makeBookHash(id);
          idToHash[id] = h;
          hashes.push(h);
        }

        const placeholders = hashes.map(() => "?").join(",");
        const stmt = env.DB.prepare(
          `SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash IN (${placeholders})`
        ).bind(...hashes);
        const { results } = await stmt.all();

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
          if (byHash[h]) metrics[id] = { hash: h, ...byHash[h] };
        }
        return jsonResponse({ metrics });
      } catch (_) {
        return jsonResponse({ metrics: {} }, 200);
      }
    }

    // 2. Like / Dislike: generates hash ON-DEMAND and upserts once per book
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

        await env.DB.prepare(`
          INSERT INTO book_metrics (book_hash, likes, dislikes, reads, updated_at)
          VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP)
          ON CONFLICT(book_hash) DO UPDATE SET
            likes = MAX(0, book_metrics.likes + ?),
            dislikes = MAX(0, book_metrics.dislikes + ?),
            updated_at = CURRENT_TIMESTAMP
        `).bind(bookHash, Math.max(0, likeDelta), Math.max(0, dislikeDelta), likeDelta, dislikeDelta).run();

        const row = await env.DB.prepare(
          `SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash = ?`
        ).bind(bookHash).first();

        return jsonResponse({ ok: true, metric: row });
      } catch (_) {
        return jsonResponse({ error: "Database error" }, 500);
      }
    }

    // 3. Read tracking: generates hash ON-DEMAND when user opens reader
    if (url.pathname === "/api/read" && request.method === "POST") {
      try {
        const { canonicalId } = await request.json();
        if (!canonicalId) return jsonResponse({ error: "Missing book id" }, 400);

        const bookHash = await makeBookHash(canonicalId);
        await env.DB.prepare(`
          INSERT INTO book_metrics (book_hash, likes, dislikes, reads, updated_at)
          VALUES (?, 0, 0, 1, CURRENT_TIMESTAMP)
          ON CONFLICT(book_hash) DO UPDATE SET
            reads = book_metrics.reads + 1,
            updated_at = CURRENT_TIMESTAMP
        `).bind(bookHash).run();

        const row = await env.DB.prepare(
          `SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash = ?`
        ).bind(bookHash).first();

        return jsonResponse({ ok: true, metric: row });
      } catch (_) {
        return jsonResponse({ error: "Database error" }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};