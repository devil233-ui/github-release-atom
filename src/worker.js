/**
 * github-release-atom — Cloudflare Worker
 *
 * 订阅 GitHub 仓库的 Release，精确过滤掉 prerelease/draft，输出标准 Atom feed。
 *
 * 设计要点（重要）：
 *  - 正文直接使用 GitHub 官方 releases.atom 里「已渲染好的完整 HTML」，
 *    因此图片、链接、排版和官方源完全一致，不会丢内容。
 *  - prerelease/draft 过滤无法靠官方 atom 判断，因此同时调用 REST API
 *    /repos/{owner}/{repo}/releases 拿到 tag_name 的 prerelease/draft 标记，
 *    用 tag 名把两者对应上，过滤掉预发布。
 *
 * 用法：
 *   /?repo=owner/repo              仓库 Releases（默认过滤 prerelease/draft）
 *   /?repo=a/b&repo=c/d            多仓库合成一个 feed
 *   /github/repos/<owner>          用户/组织最新创建的仓库（也支持 /?user=<owner>，兼容尾随 /feed）
 *   /github/topics/<topic>         Topic 下仓库（也支持 /?topic=<topic>&sort=updated|created|stars）
 * 可选：pre=1 同时包含 prerelease（对照用）；per=<n> 每仓/每用户/每 Topic 最多条数（默认20，最大50）
 */

const GITHUB_API = 'https://api.github.com';
const DEFAULT_PER = 20;
const MAX_PER = 50;
const CACHE_TTL_SEC = 5 * 60;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function rfc3339(iso) {
  if (!iso) return new Date().toISOString();
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

/** 从官方 releases.atom 的 XML 里解析 entry 数组 */
function parseOfficialAtom(xml) {
  const entries = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = entryRe.exec(xml))) {
    const body = m[1];
    const id = /<id[^>]*>([\s\S]*?)<\/id>/.exec(body);
    const title = /<title[^>]*>([\s\S]*?)<\/title>/.exec(body);
    const updated = /<updated[^>]*>([\s\S]*?)<\/updated>/.exec(body);
    const link = /<link[^>]*href="([^"]*)"[^>]*rel="alternate"[^>]*>/.exec(body) || /<link[^>]*rel="alternate"[^>]*href="([^"]*)"[^>]*>/.exec(body);
    const content = /<content[^>]*type="html"[^>]*>([\s\S]*?)<\/content>/.exec(body);
    // entry 里可能带有嵌套的 content（Atom 允许）。取完整 content 原文。
    const author = /<author>\s*<name>([\s\S]*?)<\/name>/.exec(body);
    entries.push({
      id: id ? id[1].trim() : '',
      title: title ? unescapeXml(title[1]) : '',
      updated: updated ? updated[1].trim() : '',
      link: link ? unescapeXml(link[1]) : '',
      contentHtml: content ? content[1] : '',
      author: author ? author[1].trim() : '',
    });
  }
  return entries;
}

function unescapeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 从 release tag 链接或 atom id 里提取 tag 名 */
function tagFromEntry(e) {
  const m = /releases\/tag\/([^\/?#]+)/.exec(e.link);
  if (m) return decodeURIComponent(m[1]);
  // id 形如 tag:github.com,2008:Repository/123456/0.18.0
  const im = /\/[^\/]+\/([^\/]+)$/.exec(e.id);
  return im ? im[1] : '';
}

/** 拉取官方 releases.atom */
async function fetchOfficialAtom(repo, token) {
  const url = `https://github.com/${repo}/releases.atom`;
  const headers = { 'User-Agent': 'github-release-atom-worker' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const resp = await fetch(url, { headers, signal: ctrl.signal });
    if (!resp.ok) throw new Error(`官方 Atom 返回 ${resp.status} (${repo})`);
    return await resp.text();
  } finally {
    clearTimeout(timer);
  }
}

/** 拉取 REST API 拿到 tag -> prerelease/draft 映射（一路翻页） */
async function fetchPrereleaseMap(repo, token) {
  const ret = new Map();
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'github-release-atom-worker',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  // 官方 releases.atom 只返回最新 10 条，REST 第一页（100 条）必然覆盖，
  // 因此只拉 1 页即可，既省限流又降延迟。
  for (let page = 1; page <= 1; page++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const resp = await fetch(`${GITHUB_API}/repos/${repo}/releases?per_page=100&page=${page}`, {
        headers,
        signal: ctrl.signal,
      });
      if (!resp.ok) throw new Error(`GitHub API ${resp.status} (${repo})`);
      const batch = await resp.json();
      if (!Array.isArray(batch)) break;
      for (const r of batch) ret.set(r.tag_name, { prerelease: !!r.prerelease, draft: !!r.draft });
      if (batch.length < 100) break;
      const link = resp.headers.get('link') || '';
      if (!link.includes('rel="next"')) break;
    } finally {
      clearTimeout(timer);
    }
  }
  return ret;
}

function buildRepoEntry(r, mode) {
  const isTopic = mode === 'topics';
  const desc = r.description ? esc(r.description) : '暂无简介';
  const parts = [`<p>${desc}</p>`];
  const meta = [];
  if (r.language) meta.push(`语言：${esc(r.language)}`);
  meta.push(`⭐ ${Number(r.stargazers_count || 0)}`);
  meta.push(`🍴 ${Number(r.forks_count || 0)}`);
  if (r.archived) meta.push('已归档');
  parts.push(`<p>${meta.join(' · ')}</p>`);
  if (Array.isArray(r.topics) && r.topics.length > 0) {
    parts.push(`<p>Topics：${r.topics.map((t) => `<code>${esc(t)}</code>`).join(' ')}</p>`);
  }
  if (r.homepage) {
    const safeHome = String(r.homepage).trim();
    if (/^https?:\/\//i.test(safeHome)) {
      parts.push(`<p>主页：<a href="${esc(safeHome)}">${esc(safeHome)}</a></p>`);
    }
  }
  const timeInfo = [];
  if (r.created_at) timeInfo.push(`创建：${esc(rfc3339(r.created_at))}`);
  if (r.updated_at) timeInfo.push(`更新：${esc(rfc3339(r.updated_at))}`);
  if (timeInfo.length > 0) {
    parts.push(`<p><small>${timeInfo.join(' · ')}</small></p>`);
  }
  const html = parts.join('\n');
  return {
    id: `tag:github.com,2008:Repo/${r.id}`,
    title: r.full_name || r.name || '',
    updated: isTopic ? (r.updated_at || r.pushed_at || r.created_at) : (r.created_at || r.updated_at),
    link: r.html_url || '',
    author: r.owner?.login || '',
    // buildAtom 会把 contentHtml 原样放进 <content type="html">...</content>，
    // 因此这里必须做一次 XML 转义。
    contentHtml: esc(html),
  };
}

function githubApiHeaders(token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'github-release-atom-worker',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** 拉取用户或组织的仓库列表（按创建时间倒序） */
async function fetchUserRepos(owner, per, token) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const apiUrl = `${GITHUB_API}/users/${encodeURIComponent(owner)}/repos?sort=created&direction=desc&per_page=${per}`;
    const resp = await fetch(apiUrl, { headers: githubApiHeaders(token), signal: ctrl.signal });
    if (!resp.ok) throw new Error(`GitHub API ${resp.status} (user:${owner})`);
    const batch = await resp.json();
    return Array.isArray(batch) ? batch : [];
  } finally {
    clearTimeout(timer);
  }
}

/** 拉取指定 Topic 下的仓库列表 */
async function fetchTopicRepos(topic, per, sort, token) {
  const allowedSorts = ['updated', 'created', 'stars'];
  const finalSort = allowedSorts.includes(sort) ? sort : 'updated';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const q = encodeURIComponent(`topic:${topic}`);
    const apiUrl = `${GITHUB_API}/search/repositories?q=${q}&sort=${finalSort}&order=desc&per_page=${per}`;
    const resp = await fetch(apiUrl, { headers: githubApiHeaders(token), signal: ctrl.signal });
    if (!resp.ok) throw new Error(`GitHub API ${resp.status} (topic:${topic})`);
    const data = await resp.json();
    return Array.isArray(data?.items) ? data.items : [];
  } finally {
    clearTimeout(timer);
  }
}

function buildAtom(feedTitleTxt, feedId, feedLink, entries) {
  const updated = entries.length ? entries[0].updated : new Date().toISOString();
  const body = entries
    .map((e) => {
      return `  <entry>
    <title>${esc(e.title)}</title>
    <id>${esc(e.id)}</id>
    <updated>${rfc3339(e.updated)}</updated>
    <published>${rfc3339(e.updated)}</published>
    <link rel="alternate" type="text/html" href="${esc(e.link)}"/>
    <content type="html">${e.contentHtml}</content>
    <author><name>${esc(e.author)}</name></author>
  </entry>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${esc(feedTitleTxt)}</title>
  <id>${esc(feedId)}</id>
  <updated>${updated}</updated>
  <link rel="self" type="application/atom+xml" href="${esc(feedLink)}"/>
${body}
</feed>
`;
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const repos = url.searchParams.getAll('repo');
  const queryUsers = url.searchParams.getAll('user');
  const queryTopic = (url.searchParams.get('topic') || '').trim();
  const sortParam = (url.searchParams.get('sort') || 'updated').trim().toLowerCase();
  const includePre = url.searchParams.get('pre') === '1';
  const perRaw = parseInt(url.searchParams.get('per') || '', 10);
  const per = Number.isFinite(perRaw) ? Math.min(Math.max(perRaw, 1), MAX_PER) : DEFAULT_PER;
  const token = env?.GITHUB_TOKEN;

  const userPathMatch = /^\/github\/repos\/([^/]+)(?:\/feed)?$/i.exec(path);
  const topicPathMatch = /^\/github\/topics\/([^/]+)(?:\/feed)?$/i.exec(path);

  const owners = [];
  if (userPathMatch) owners.push(decodeURIComponent(userPathMatch[1]));
  for (const u of queryUsers) {
    const trimmed = u.trim();
    if (trimmed && !owners.includes(trimmed)) owners.push(trimmed);
  }
  const topic = topicPathMatch ? decodeURIComponent(topicPathMatch[1]) : queryTopic;

  if (owners.length === 0 && !topic && repos.length === 0) {
    return new Response(
      'github-release-atom worker 运行中。\n\n可用路由：\n' +
        '  /?repo=Scighost/Starward                 仓库 Releases（默认过滤 prerelease/draft，加 pre=1 包含预发布）\n' +
        '  /github/repos/<owner>                    用户/组织最新创建的仓库（也支持 /?user=<owner>，兼容尾随 /feed）\n' +
        '  /github/topics/<topic>                   Topic 下仓库（也支持 /?topic=<topic>&sort=updated|created|stars）\n' +
        '可选参数：per=<n> 每项最多条数（默认20，最大50）\n',
      { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
    );
  }

  const cacheKey = new Request(url.href, { method: 'GET' });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    return new Response(cached.body, {
      status: cached.status,
      headers: {
        'Content-Type': 'application/atom+xml; charset=utf-8',
        'Cache-Control': `public, max-age=${CACHE_TTL_SEC}`,
        'X-GHR-Filter': owners.length > 0 ? 'repos' : (topic ? 'topics' : (includePre ? 'all' : 'stable-only')),
      },
    });
  }

  let feed;
  try {
    const feedLink = url.origin + url.pathname + url.search;
    if (owners.length > 0) {
      const merged = [];
      for (const owner of owners) {
        const list = await fetchUserRepos(owner, per, token);
        merged.push(...list.map((r) => buildRepoEntry(r, 'repos')));
      }
      merged.sort((a, b) => new Date(b.updated) - new Date(a.updated));
      const cap = per * Math.max(owners.length, 1);
      const feedTitle = `${owners.join(', ')}'s GitHub repositories`;
      const feedId = `tag:github.com,2008:user-repos/${owners.join('+')}`;
      feed = buildAtom(feedTitle, feedId, feedLink, merged.slice(0, cap));
    } else if (topic) {
      const finalSort = ['updated', 'created', 'stars'].includes(sortParam) ? sortParam : 'updated';
      const list = await fetchTopicRepos(topic, per, finalSort, token);
      const entries = list.map((r) => buildRepoEntry(r, 'topics'));
      const feedTitle = `${topic} · GitHub Topics`;
      const feedId = `tag:github.com,2008:topic-repos/${topic}/${finalSort}`;
      feed = buildAtom(feedTitle, feedId, feedLink, entries.slice(0, per));
    } else {
      const merged = [];
      for (const repo of repos) {
        const [atomXml, preMap] = await Promise.all([
          fetchOfficialAtom(repo, token),
          fetchPrereleaseMap(repo, token),
        ]);
        let entries = parseOfficialAtom(atomXml);
        if (!includePre) {
          entries = entries.filter((e) => {
            const st = preMap.get(tagFromEntry(e));
            // tag 不在 REST 映射里 = 纯 tag 无 release（如 0.18.1）→ 丢弃；
            // 有 release 但标记为 prerelease/draft → 丢弃。
            if (!st) return false;
            return !st.prerelease && !st.draft;
          });
        }
        merged.push(...entries.slice(0, per));
      }
      // 多仓库按 updated 汇总排序
      merged.sort((a, b) => new Date(b.updated) - new Date(a.updated));
      const cap = per * Math.max(repos.length, 1);
      const feedTitle = `${repos.join(', ')} — Releases${includePre ? '' : ' (stable)'}`;
      const feedId = `tag:github.com,2008:releases/${repos.join('+')}/${includePre ? 'all' : 'stable'}`;
      feed = buildAtom(feedTitle, feedId, feedLink, merged.slice(0, cap));
    }
  } catch (e) {
    return new Response(`生成失败：${esc(e.message)}`, {
      status: 502,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        // 失败响应绝不缓存，否则一次限流会把错误页粘住直到 TTL 过期。
        'Cache-Control': 'no-store',
      },
    });
  }

  const resp = new Response(feed, {
    status: 200,
    headers: {
      'Content-Type': 'application/atom+xml; charset=utf-8',
      'Cache-Control': `public, max-age=${CACHE_TTL_SEC}`,
      'ETag': `"${hash(feed)}"`,
    },
  });

  await cache.put(cacheKey, resp.clone());
  return resp;
}

function hash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

// ES Module 格式：只有这种写法能通过 env 拿到 wrangler secret（GITHUB_TOKEN）。
// 旧的 Service Worker 写法（addEventListener + event.env）拿不到 env，
// 会导致请求始终按匿名调用 GitHub API，60 次/小时打满后全部 403。
export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};

// 供本地单元测试复用内部纯函数。
export { esc, rfc3339, buildAtom, buildRepoEntry, parseOfficialAtom, tagFromEntry, unescapeXml };
