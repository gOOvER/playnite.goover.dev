/**
 * NiteForge Live Catalog Worker
 * Serves static assets normally and dynamically enriches /catalog.json
 * with the latest GitHub Releases from github.com/NiteForge/* (15-min edge cache).
 */

const CACHE_TTL_SECONDS = 900; // 15 minutes

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function extractChangelogSummary(body, version) {
  if (!body || typeof body !== "string") return null;
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("---") && !l.startsWith("**Full Changelog"));
  if (lines.length === 0) return null;
  const first = lines[0].replace(/^[-*•]\s*/, "").trim();
  if (!first) return null;
  return `v${version} - ${first.slice(0, 180)}`;
}

async function fetchLatestRelease(owner, repo, env) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "niteforge-catalog-worker/1.0"
  };
  if (env && env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }

  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
    headers,
    cf: { cacheTtl: CACHE_TTL_SECONDS, cacheEverything: true }
  });
  if (!res.ok) return null;
  return res.json();
}

async function buildLiveCatalog(request, env) {
  const baseUrl = new URL("/catalog.json", request.url);
  const baseRes = await env.ASSETS.fetch(new Request(baseUrl.toString()));
  if (!baseRes.ok) {
    return new Response(JSON.stringify({ error: "Base catalog.json not found" }), {
      status: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" }
    });
  }

  const catalog = await baseRes.json();
  if (!Array.isArray(catalog.addons)) {
    return new Response(JSON.stringify(catalog, null, 2), {
      headers: { "Content-Type": "application/json; charset=utf-8" }
    });
  }

  const enriched = await Promise.all(
    catalog.addons.map(async (addon) => {
      const match =
        typeof addon.repoUrl === "string"
          ? addon.repoUrl.match(/^https:\/\/github\.com\/(NiteForge)\/([^/?#]+)/i)
          : null;
      if (!match) return addon;

      try {
        const release = await fetchLatestRelease(match[1], match[2], env);
        if (!release || !release.tag_name) return addon;

        const assets = Array.isArray(release.assets) ? release.assets : [];
        const pkgAsset = assets.find((a) => /\.(pext|pthm)$/i.test(a.name || ""));
        if (!pkgAsset || !pkgAsset.browser_download_url) return addon;

        const cleanVer = String(release.tag_name).replace(/^v/i, "").trim();
        const relDate =
          typeof release.published_at === "string" && release.published_at.length >= 10
            ? release.published_at.slice(0, 10)
            : addon.releaseDate;
        const sizeLabel = formatBytes(pkgAsset.size) || addon.fileSize;
        const summary = extractChangelogSummary(release.body, cleanVer);

        return {
          ...addon,
          version: cleanVer || addon.version,
          releaseDate: relDate,
          packageUrl: pkgAsset.browser_download_url,
          fileSize: sizeLabel,
          changelog: summary ? [summary] : addon.changelog
        };
      } catch {
        return addon;
      }
    })
  );

  const payload = {
    schemaVersion: catalog.schemaVersion || 1,
    updatedAt: new Date().toISOString(),
    source: "live-github-releases",
    addons: enriched
  };

  return new Response(JSON.stringify(payload, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
      "Access-Control-Allow-Origin": "*"
    }
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/catalog.json" || url.pathname === "/api/catalog.json")) {
      const cache = caches.default;
      const cacheKey = new Request(new URL("/catalog.json", url.origin).toString(), { method: "GET" });
      const bypass = url.searchParams.get("refresh") === "1";

      if (!bypass) {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      }

      const response = await buildLiveCatalog(request, env);
      if (response.ok) {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
      return response;
    }

    return env.ASSETS.fetch(request);
  }
};
