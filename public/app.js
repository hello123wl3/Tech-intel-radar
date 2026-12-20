/* 海外科技一手情报雷达 - 前端核心逻辑（含跨源去重聚类 + GitHub 大白话解读 + 抖音选题工作台） */

const state = {
  userData: null,
  builtinRss: [],
  activeRss: [],
  timeRange: "24h",      // 1h | 6h | 24h | 7d | all
  globalQuery: "",
  gnewsWhen: "1d",       // 1h | 1d | 7d
  hnQuery: "",
  ghMode: "created",     // created | pushed
  ghLang: "",
  ghKeyword: "",
  sourceCache: {},       // sourceId -> { ok, error, updatedAt, fromCache, stale, items, loading }
  selectedTopicIds: new Set(),
  llmResults: {},        // itemId -> { loading, plain_zh, why_shoot, error }
  clusterFolded: false,
  autoRefreshTimer: null,
  draftGnewsGroups: [],
  draftCustomRss: [],
  draftDisabledRssIds: new Set(),
};

// ===== 工具函数：时间换算（严格北京时间 UTC+8） =====
function toBeijingParts(ms) {
  if (!ms || Number.isNaN(Number(ms))) return null;
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    yyyy: d.getUTCFullYear(),
    MM: pad(d.getUTCMonth() + 1),
    dd: pad(d.getUTCDate()),
    HH: pad(d.getUTCHours()),
    mm: pad(d.getUTCMinutes()),
    ss: pad(d.getUTCSeconds()),
  };
}

function formatBeijingShort(ms) {
  const p = toBeijingParts(ms);
  if (!p) return "时间未知";
  return `${p.MM}-${p.dd} ${p.HH}:${p.mm}`;
}

function formatBeijingClock(ms) {
  const p = toBeijingParts(ms);
  if (!p) return "--:--:--";
  return `${p.HH}:${p.mm}:${p.ss}`;
}

function formatRelativeTime(ms) {
  if (!ms) return "时间未知";
  const diffSec = Math.floor((Date.now() - Number(ms)) / 1000);
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} 天前`;
}

function isFreshWithin2Hours(ms) {
  if (!ms) return false;
  const diffMs = Date.now() - Number(ms);
  return diffMs >= -300000 && diffMs <= 2 * 3600 * 1000;
}

function passTimeRange(ms) {
  if (state.timeRange === "all" || !ms) return true;
  const map = {
    "1h": 1 * 3600 * 1000,
    "6h": 6 * 3600 * 1000,
    "24h": 24 * 3600 * 1000,
    "7d": 7 * 24 * 3600 * 1000,
  };
  const limit = map[state.timeRange];
  if (!limit) return true;
  return Date.now() - Number(ms) <= limit;
}

function passGlobalSearch(item) {
  const q = state.globalQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = `${item.title || ""} ${item.summary || ""} ${item.sourceName || ""} ${item.language || ""} ${(item.topics || []).join(" ")}`.toLowerCase();
  return hay.includes(q);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2800);
}

async function copyText(text, successMsg) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    showToast(successMsg || "已复制到剪贴板");
    return true;
  } catch (err) {
    showToast("复制失败，请手动全选复制");
    return false;
  }
}

function isLlmConfigured() {
  const s = state.userData?.settings || {};
  return Boolean((s.llmBaseUrl || "").trim() && (s.llmApiKey || "").trim() && (s.llmModel || "").trim());
}

// ===== 后端 API 交互 =====
async function apiGetState() {
  const res = await fetch("/api/state");
  return res.json();
}

async function apiSaveState(patch) {
  const res = await fetch("/api/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const json = await res.json();
  if (json.ok) {
    state.userData = json.data;
    if (json.activeRss) state.activeRss = json.activeRss;
    updateTopBadges();
  }
  return json;
}

async function apiFetchSource(sourceId, params = {}, force = false) {
  const sp = new URLSearchParams({ id: sourceId, force: force ? "1" : "0", ...params });
  const res = await fetch(`/api/source?${sp.toString()}`);
  return res.json();
}

// ===== 升级功能 1：跨源去重与事件聚类引擎（🔥 多平台热议） =====
const KNOWN_ENTITIES = [
  "openai", "anthropic", "claude", "chatgpt", "sora", "codex",
  "deepmind", "google", "gemini", "veo", "gemma",
  "nvidia", "blackwell", "rubin", "cuda",
  "meta", "llama", "xai", "grok", "tesla", "spacex",
  "microsoft", "copilot", "apple", "siri", "amazon", "aws",
  "huggingface", "hugging face", "github", "mistral", "deepseek",
  "qwen", "alibaba", "bytedance", "perplexity", "cursor", "windsurf",
  "sam altman", "dario amodei", "jensen huang", "elon musk",
  "demis hassabis", "satya nadella", "mark zuckerberg", "karpathy", "sutskever",
];

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "for", "of", "to", "in", "on", "at", "by", "with",
  "from", "as", "is", "are", "was", "were", "be", "been", "it", "its", "this", "that",
  "new", "how", "why", "what", "when", "who", "will", "can", "into", "over", "after",
  "about", "out", "up", "more", "most", "just", "now", "says", "said", "report",
  "show", "hn", "ask", "launch", "launches", "launched", "release", "releases",
  "released", "announces", "announced", "update", "updates", "using", "uses", "via",
  "your", "our", "their", "has", "have", "had", "not", "but", "all", "get", "make",
]);

function normalizeUrl(rawUrl) {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "ref", "fbclid", "gclid"].forEach((k) =>
      u.searchParams.delete(k)
    );
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    const path = u.pathname.replace(/\/+$/, "");
    const search = u.searchParams.toString();
    return `${host}${path}${search ? "?" + search : ""}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

function extractEventSignature(item) {
  const title = (item.title || "").toLowerCase();
  const entities = new Set();

  for (const ent of KNOWN_ENTITIES) {
    const escaped = ent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
    if (re.test(title)) {
      entities.add(ent);
    }
  }

  // 提取具体模型/版本号（如 gpt-5, gpt-4o, o3, o4-mini, claude 4, gemini 2.5, llama 4, r2, v3）
  const modelMatches =
    title.match(/\b(?:gpt[-\s]?\d+(?:\.\d+)?[a-z]?|o[134](?:-mini|-pro)?|claude[-\s]?\d+(?:\.\d+)?|gemini[-\s]?\d+(?:\.\d+)?|llama[-\s]?\d+(?:\.\d+)?|grok[-\s]?\d+(?:\.\d+)?|qwen[-\s]?\d+(?:\.\d+)?|deepseek[-\s]?[rv]\d+(?:\.\d+)?|veo[-\s]?\d+|sora[-\s]?\d+|mcp|agentkit|operator)\b/gi) || [];
  const models = new Set(modelMatches.map((m) => m.toLowerCase().replace(/\s+/g, "-")));

  // 有效实词分词
  const rawTokens = title.replace(/[^a-z0-9\u4e00-\u9fa5\-]+/g, " ").split(/\s+/);
  const tokens = new Set();
  for (const t of rawTokens) {
    if (t.length >= 3 && !STOP_WORDS.has(t) && !/^\d+$/.test(t)) {
      tokens.add(t);
    }
  }

  return {
    normUrl: normalizeUrl(item.url),
    entities,
    models,
    tokens,
    sourceBucket: `${item.sourceId}::${(item.sourceName || "").toLowerCase()}`,
  };
}

function intersectSize(setA, setB) {
  let count = 0;
  for (const v of setA) {
    if (setB.has(v)) count += 1;
  }
  return count;
}

function shouldMergeIntoCluster(sigA, sigB) {
  // 1. 同一链接必合并
  if (sigA.normUrl && sigA.normUrl === sigB.normUrl) return true;

  const sharedEntities = intersectSize(sigA.entities, sigB.entities);
  const sharedModels = intersectSize(sigA.models, sigB.models);
  const sharedTokens = intersectSize(sigA.tokens, sigB.tokens);
  const unionTokens = sigA.tokens.size + sigB.tokens.size - sharedTokens;
  const minTokens = Math.min(sigA.tokens.size, sigB.tokens.size);

  // 2. 命中同一公司/实体 + 同一具体模型/版本号
  if (sharedEntities >= 1 && sharedModels >= 1) return true;

  // 3. 标题有效词高度重合
  if (minTokens >= 3 && unionTokens > 0) {
    const jaccard = sharedTokens / unionTokens;
    const overlapRatio = sharedTokens / minTokens;
    if (jaccard >= 0.36 || (sharedTokens >= 3 && overlapRatio >= 0.55)) {
      return true;
    }
  }

  // 4. 共享实体 + 至少 2 个其他共同实词
  if (sharedEntities >= 1 && sharedTokens >= 3) {
    return true;
  }

  return false;
}

function computeHotClusters() {
  const allItems = [];
  for (const [srcId, entry] of Object.entries(state.sourceCache)) {
    if (!entry || !Array.isArray(entry.items)) continue;
    for (const item of entry.items) {
      if (!passTimeRange(item.publishedAt)) continue;
      if (!passGlobalSearch(item)) continue;
      allItems.push({ ...item, _srcId: srcId });
    }
  }

  // 按时间降序，优先让最新/官方文章做主条目
  allItems.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));

  const clusters = [];
  for (const item of allItems) {
    const sig = extractEventSignature(item);
    let matchedCluster = null;

    for (const c of clusters) {
      if (shouldMergeIntoCluster(sig, c.sig)) {
        matchedCluster = c;
        break;
      }
    }

    if (!matchedCluster) {
      clusters.push({
        id: `cluster_${clusters.length}_${item.id}`,
        primary: item,
        items: [item],
        seenUrls: new Set([sig.normUrl]),
        sourceNames: new Set([item.sourceName || item._srcId]),
        sourceIds: new Set([item._srcId]),
        sig: {
          normUrl: sig.normUrl,
          entities: new Set(sig.entities),
          models: new Set(sig.models),
          tokens: new Set(sig.tokens),
        },
        latestAt: item.publishedAt || 0,
      });
    } else {
      // 去重：完全相同的 URL 且来自同一源不重复堆叠
      const urlKey = `${item._srcId}::${sig.normUrl}`;
      if (!matchedCluster.seenUrls.has(urlKey)) {
        matchedCluster.seenUrls.add(urlKey);
        matchedCluster.items.push(item);
      }
      matchedCluster.sourceNames.add(item.sourceName || item._srcId);
      matchedCluster.sourceIds.add(item._srcId);
      for (const e of sig.entities) matchedCluster.sig.entities.add(e);
      for (const m of sig.models) matchedCluster.sig.models.add(m);
      if ((item.publishedAt || 0) > matchedCluster.latestAt) {
        matchedCluster.latestAt = item.publishedAt || 0;
      }
      // 如果新条目来自官方博客，优先作为主标题展示
      if (item._srcId.startsWith("rss_openai") || item._srcId.startsWith("rss_deepmind") || item._srcId.startsWith("rss_huggingface")) {
        matchedCluster.primary = item;
      }
    }
  }

  // 仅保留跨 >=2 个不同来源/媒体报道的真热点，按覆盖来源数降序 -> 最新时间降序
  return clusters
    .filter((c) => c.sourceNames.size >= 2 || (c.sourceIds.size >= 2 && c.items.length >= 2))
    .sort((a, b) => {
      const diffCount = b.sourceNames.size - a.sourceNames.size;
      if (diffCount !== 0) return diffCount;
      return b.latestAt - a.latestAt;
    })
    .slice(0, 9);
}

function renderHotClusters() {
  const grid = document.getElementById("hotClusterGrid");
  const summaryEl = document.getElementById("clusterSummary");
  if (state.clusterFolded) {
    grid.classList.add("hidden");
    return;
  }
  grid.classList.remove("hidden");

  const clusters = computeHotClusters();
  const loadedCount = Object.values(state.sourceCache).filter((s) => s && !s.loading).length;

  if (!clusters.length) {
    summaryEl.textContent = loadedCount ? "当前筛选下暂无跨源重合事件" : "正在聚合各平台情报...";
    grid.innerHTML = `<div class="empty-hint">${
      loadedCount
        ? "当前时间范围内暂未检测到被 2 个以上平台同时报道的重合事件，可切换顶部「近24小时 / 近7天」或点击「立即刷新」扩大范围。"
        : "正在并发拉取各平台情报并自动执行跨源去重聚类..."
    }</div>`;
    return;
  }

  summaryEl.textContent = `已聚合 ${clusters.length} 个跨平台热议事件`;

  grid.innerHTML = clusters
    .map((c) => {
      const count = Math.max(c.sourceNames.size, c.items.length);
      const isMega = count >= 3;
      const fresh = isFreshWithin2Hours(c.latestAt);
      const tags = [...c.sig.entities, ...c.sig.models].slice(0, 5);
      const sourcesArr = Array.from(c.sourceNames).slice(0, 6);
      const inPool = isInTopicPool(c.id);

      return `
        <article class="cluster-card" data-cluster-id="${escapeHtml(c.id)}">
          <div class="cluster-head">
            <span class="cluster-count-badge ${isMega ? "mega" : ""}">
              🔥 ${count} 个来源热议${isMega ? " · 爆款预警" : ""}
            </span>
            <span class="news-time-wrap">
              ${fresh ? '<span class="fresh-badge">刚刚/最新</span>' : ""}
              <span class="muted-text">${escapeHtml(formatRelativeTime(c.latestAt))} · ${escapeHtml(formatBeijingShort(c.latestAt))}</span>
            </span>
          </div>

          <a class="cluster-title" href="${escapeHtml(c.primary.url)}" target="_blank" rel="noopener noreferrer">
            ${escapeHtml(c.primary.title)}
          </a>

          ${
            tags.length
              ? `<div class="cluster-entities">${tags.map((t) => `<span class="entity-chip">#${escapeHtml(t)}</span>`).join("")}</div>`
              : ""
          }

          <div class="cluster-sources">
            ${sourcesArr.map((s) => `<span class="source-chip">${escapeHtml(s)}</span>`).join("")}
          </div>

          <details class="cluster-details">
            <summary class="muted-text" style="cursor:pointer;">展开查看全部 ${c.items.length} 条多方报道原文</summary>
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
              ${c.items
                .slice(0, 8)
                .map(
                  (sub) => `
                <div class="cluster-sub-item">
                  <a href="${escapeHtml(sub.url)}" target="_blank" rel="noopener noreferrer">
                    [${escapeHtml(sub.sourceName)}] ${escapeHtml(sub.title)}
                  </a>
                  <span style="flex-shrink:0;">${escapeHtml(formatBeijingShort(sub.publishedAt))}</span>
                </div>
              `
                )
                .join("")}
            </div>
          </details>

          <div class="news-actions">
            <a class="action-btn" href="${escapeHtml(c.primary.url)}" target="_blank" rel="noopener noreferrer">打开主原文</a>
            <button class="action-btn ${inPool ? "in-pool" : ""}" data-cluster-action="pool" data-id="${escapeHtml(c.id)}">
              ${inPool ? "✓ 已在选题池" : "+ 加入今日选题"}
            </button>
            <button class="action-btn" data-cluster-action="copy" data-id="${escapeHtml(c.id)}">一键复制多源素材</button>
          </div>
        </article>
      `;
    })
    .join("");

  // 缓存当前 clusters 以便点击事件引用
  state._lastClusters = Object.fromEntries(clusters.map((c) => [c.id, c]));
}

// ===== 升级功能 2：GitHub 卡片「用大白话解读这个项目值不值得讲」提示词生成 =====
function buildGithubExplainPrompt(item) {
  const repoName = item.repoName || item.title;
  const readmeUrl = item.readmeUrl || `${item.url}#readme`;
  const stars = item.stars != null ? item.stars : "未知";
  const lang = item.language || "未知";
  const bjTime = formatBeijingShort(item.publishedAt);

  return `请你作为我的「海外科技信息差」抖音口播选题顾问，用零编程基础普通人能听懂的大白话，帮我深度解读下面这个 GitHub 热门飙升开源项目，判断它值不值得拍成一条抖音短视频：

- 项目名称：${repoName}
- README 链接：${readmeUrl}
- 仓库地址：${item.url}
- 当前 Star 数：${stars}（主要语言：${lang}，最近动态北京时间：${bjTime}）
- 官方英文简介：${item.summary || "无"}

请帮我输出以下 4 点（全程说人话、不要堆砌晦涩代码术语）：
1. 【一句话大白话】这个项目到底是干嘛的？解决了什么痛点？
2. 【普通人实际用途】对不会写代码的普通人、职场人或自媒体创作者，它能直接用来做什么或省什么事？
3. 【值不值得讲（1～10分）】给出推荐指数和理由：有没有足够的“海外信息差”、视觉演示好不好拍、抖音观众会不会买账？
4. 【如果值得拍】给我 1 个 3 秒吸睛开头钩子 + 1 个大字报封面标题建议。`;
}

// ===== 通用素材复制 & Antigravity 口播任务口令拼装 =====
function buildSingleMaterialText(item) {
  const bjTime = formatBeijingShort(item.publishedAt);
  let extra = "";
  if (item.type === "github") {
    extra = `\nStars：${item.stars || 0} | 语言：${item.language || "未知"}\nREADME：${item.readmeUrl || item.url}`;
  } else if (item.type === "hn") {
    extra = `\nHN 热度：${item.points || 0} 分 / ${item.comments || 0} 评论 | 讨论页：${item.hnUrl || ""}`;
  }
  return `【${item.sourceName}】${item.title}\n发布时间（北京时间）：${bjTime}\n原文链接：${item.url}${extra}\n简介：${item.summary || "无"}`;
}

function buildClusterMaterialText(cluster) {
  const lines = [
    `【🔥 多平台热议（${cluster.sourceNames.size} 个来源同时报道）】`,
    `核心标题：${cluster.primary.title}`,
    `最新报道时间（北京时间）：${formatBeijingShort(cluster.latestAt)}`,
    `报道来源：${Array.from(cluster.sourceNames).join("、")}`,
    `各平台原文链接：`,
  ];
  cluster.items.slice(0, 6).forEach((sub, idx) => {
    lines.push(`${idx + 1}. [${sub.sourceName}] ${sub.title} -> ${sub.url}`);
  });
  return lines.join("\n");
}

function buildAntigravityTaskPrompt(selectedItems) {
  const blocks = selectedItems.map((item, idx) => {
    const bjTime = formatBeijingShort(item.publishedAt);
    const lines = [
      `### 热点 ${idx + 1}`,
      `- 英文原标题：${item.title}`,
      `- 来源：${item.sourceName}${item.isCluster ? `（多平台热议，共 ${item.clusterCount || 2} 个来源同时报道）` : ""}`,
      `- 发布时间（北京时间）：${bjTime}`,
      `- 原文链接：${item.url}`,
      `- 简介/背景：${item.summary || "暂无摘要，请结合原文链接核实关键事实"}`,
    ];
    if (item.extraLinks && item.extraLinks.length) {
      lines.push(`- 其他报道佐证链接：\n  ${item.extraLinks.join("\n  ")}`);
    }
    return lines.join("\n");
  });

  return `请你作为我的抖音短视频口播编导，结合下面我从「海外科技一手情报雷达」精选的 ${selectedItems.length} 条海外一手热点，用普通人能听懂的大白话，帮我讲透背后的“海外信息差”与对普通人的真实影响：

${blocks.join("\n\n")}

请严格按以下结构输出完整出片方案（说人话、去 AI 味、节奏紧凑有网感）：
1. **3 秒开头钩子**：给 2 个能瞬间留住抖音滑屏观众的强冲突/强悬念开头（每条不超过 25 字）。
2. **60～90 秒口播逐字稿**：约 260～360 字，按「3 秒抓人 → 核心事实拆解 → 为什么国内大多数人还没意识到（海外信息差）→ 普通人能怎么用/该注意什么 → 互动收尾」结构写，标出重音与停顿。
3. **镜头 / 素材收集清单**：按口播段落对应列出需要截取的官网页面、GitHub/产品演示画面、关键词大字字幕或 B-roll 素材。
4. **3 个大字报抖音封面标题建议**：每条控制在 10～16 字以内，分上下两行排版，突出反差感与紧迫感。`;
}

// ===== 数据持久化辅助（收藏、已读、选题池） =====
function isBookmarked(id) {
  return (state.userData?.bookmarks || []).some((b) => b.id === id);
}

function isRead(id) {
  return (state.userData?.readIds || []).includes(id);
}

function isInTopicPool(id) {
  return (state.userData?.topicPool || []).some((t) => t.id === id);
}

async function toggleBookmark(item) {
  const list = [...(state.userData.bookmarks || [])];
  const idx = list.findIndex((b) => b.id === item.id);
  if (idx >= 0) {
    list.splice(idx, 1);
    showToast("已取消收藏");
  } else {
    list.unshift({
      id: item.id,
      title: item.title,
      url: item.url,
      sourceName: item.sourceName,
      publishedAt: item.publishedAt,
      summary: item.summary || "",
      type: item.type || "article",
    });
    showToast("已加入收藏夹");
  }
  await apiSaveState({ bookmarks: list });
  rerenderVisible();
  renderBookmarkDrawer();
}

async function markAsRead(id, toggle = false) {
  const set = new Set(state.userData.readIds || []);
  if (toggle && set.has(id)) {
    set.delete(id);
  } else {
    set.add(id);
  }
  const arr = Array.from(set).slice(-800);
  await apiSaveState({ readIds: arr });
  rerenderVisible();
}

async function toggleTopicPool(item) {
  const list = [...(state.userData.topicPool || [])];
  const idx = list.findIndex((t) => t.id === item.id);
  if (idx >= 0) {
    list.splice(idx, 1);
    state.selectedTopicIds.delete(item.id);
    showToast("已从选题池移出");
  } else {
    list.unshift({
      id: item.id,
      title: item.title,
      url: item.url,
      sourceName: item.sourceName,
      publishedAt: item.publishedAt,
      summary: item.summary || "",
      type: item.type || "article",
      isCluster: Boolean(item.isCluster),
      clusterCount: item.clusterCount || 1,
      extraLinks: item.extraLinks || [],
    });
    if (state.selectedTopicIds.size < 3) {
      state.selectedTopicIds.add(item.id);
    }
    showToast("已加入今日选题池");
  }
  await apiSaveState({ topicPool: list });
  rerenderVisible();
  renderTopicDrawer();
}

// ===== 卡片构建与渲染 =====
function getAllSourceConfigs() {
  const core = [
    { id: "hacker_news", name: "Hacker News 实时热榜", badge: "极客风向标", grid: "core" },
    { id: "github_trending", name: "GitHub 热门飙升项目", badge: "近7天飙升", grid: "core" },
  ];
  const gnews = (state.userData?.gnewsGroups || []).map((g) => ({
    id: g.id,
    name: g.name,
    badge: g.badge || "事件雷达",
    query: g.query,
    grid: "gnews",
  }));
  const rss = (state.activeRss || []).map((r) => ({
    id: r.id,
    name: r.name,
    badge: r.badge || "RSS",
    url: r.url,
    grid: "rss",
  }));
  return { core, gnews, rss };
}

function buildBoardShells() {
  const { core, gnews, rss } = getAllSourceConfigs();
  const renderCardShell = (cfg) => {
    let subbarHtml = "";
    if (cfg.id === "hacker_news") {
      subbarHtml = `
        <div class="source-subbar">
          <input type="text" class="mini-input" id="hnSearchInput" value="${escapeHtml(state.hnQuery)}" placeholder="Algolia 搜索 HN（回车查询，清空恢复热榜）" />
          <button class="btn btn-xs btn-ghost" id="hnSearchBtn">搜索</button>
        </div>
      `;
    } else if (cfg.id === "github_trending") {
      const langs = [
        { label: "全部", kw: "", lang: "" },
        { label: "AI", kw: "AI", lang: "" },
        { label: "Agent", kw: "Agent", lang: "" },
        { label: "Python", kw: "", lang: "Python" },
        { label: "TypeScript", kw: "", lang: "TypeScript" },
      ];
      subbarHtml = `
        <div class="source-subbar">
          <button class="chip-btn ${state.ghMode === "created" ? "active" : ""}" data-gh-mode="created">7天新星</button>
          <button class="chip-btn ${state.ghMode === "pushed" ? "active" : ""}" data-gh-mode="pushed">7天活跃</button>
          ${langs
            .map((l) => {
              const active = state.ghKeyword === l.kw && state.ghLang === l.lang;
              return `<button class="chip-btn ${active ? "active" : ""}" data-gh-preset-kw="${l.kw}" data-gh-preset-lang="${l.lang}">${l.label}</button>`;
            })
            .join("")}
          <input type="text" class="mini-input" id="ghCustomKw" value="${escapeHtml(state.ghKeyword)}" placeholder="关键词回车..." style="max-width:130px;" />
        </div>
      `;
    }

    return `
      <section class="source-card" id="card_${escapeHtml(cfg.id)}" data-source-id="${escapeHtml(cfg.id)}">
        <div class="source-card-header">
          <div class="source-header-top">
            <div class="source-title-wrap">
              <h3>${escapeHtml(cfg.name)}</h3>
              <span class="source-badge">${escapeHtml(cfg.badge)}</span>
            </div>
            <div class="source-meta-right">
              <span class="updated-at" id="updated_${escapeHtml(cfg.id)}">加载中...</span>
              <button class="icon-btn" data-refresh-source="${escapeHtml(cfg.id)}" title="刷新此栏">↻</button>
            </div>
          </div>
          ${subbarHtml}
        </div>
        <div id="err_${escapeHtml(cfg.id)}"></div>
        <div class="source-card-body" id="body_${escapeHtml(cfg.id)}">
          <div class="empty-hint">正在拉取最新一手数据...</div>
        </div>
      </section>
    `;
  };

  document.getElementById("coreEngineGrid").innerHTML = core.map(renderCardShell).join("");
  document.getElementById("gnewsGrid").innerHTML = gnews.map(renderCardShell).join("");
  document.getElementById("rssGrid").innerHTML = rss.map(renderCardShell).join("");

  bindCardHeaderEvents();
}

function bindCardHeaderEvents() {
  document.querySelectorAll("[data-refresh-source]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-refresh-source");
      loadSource(id, true);
    });
  });

  const hnInput = document.getElementById("hnSearchInput");
  const hnBtn = document.getElementById("hnSearchBtn");
  if (hnInput && hnBtn) {
    const triggerHn = () => {
      state.hnQuery = hnInput.value.trim();
      loadSource("hacker_news", true);
    };
    hnBtn.addEventListener("click", triggerHn);
    hnInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") triggerHn();
    });
  }

  document.querySelectorAll("[data-gh-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.ghMode = btn.getAttribute("data-gh-mode");
      buildBoardShells();
      rerenderAllCardsFromCache();
      loadSource("github_trending", false);
    });
  });

  document.querySelectorAll("[data-gh-preset-kw]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.ghKeyword = btn.getAttribute("data-gh-preset-kw");
      state.ghLang = btn.getAttribute("data-gh-preset-lang");
      buildBoardShells();
      rerenderAllCardsFromCache();
      loadSource("github_trending", false);
    });
  });

  const ghKw = document.getElementById("ghCustomKw");
  if (ghKw) {
    ghKw.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        state.ghKeyword = ghKw.value.trim();
        state.ghLang = "";
        loadSource("github_trending", false);
      }
    });
  }
}

function renderSourceCard(sourceId) {
  const entry = state.sourceCache[sourceId];
  const bodyEl = document.getElementById(`body_${sourceId}`);
  const errEl = document.getElementById(`err_${sourceId}`);
  const updEl = document.getElementById(`updated_${sourceId}`);
  if (!bodyEl || !errEl || !updEl) return;

  if (!entry || entry.loading) {
    updEl.textContent = "更新中...";
    return;
  }

  if (entry.updatedAt) {
    updEl.textContent = `上次更新于 ${formatBeijingClock(entry.updatedAt)}`;
  } else {
    updEl.textContent = "未获取到数据";
  }

  // 错误提示（不崩溃，显示重试 + 保留旧缓存数据）
  if (!entry.ok && entry.error) {
    errEl.innerHTML = `
      <div class="error-banner">
        <span>⚠ 拉取失败：${escapeHtml(entry.error)}${entry.stale ? "（下方显示上次缓存）" : ""}</span>
        <button class="btn btn-xs btn-ghost" data-retry-source="${escapeHtml(sourceId)}">重试</button>
      </div>
    `;
    const retryBtn = errEl.querySelector("[data-retry-source]");
    if (retryBtn) {
      retryBtn.addEventListener("click", () => loadSource(sourceId, true));
    }
  } else {
    errEl.innerHTML = "";
  }

  const rawItems = entry.items || [];
  const filtered = rawItems.filter((item) => passTimeRange(item.publishedAt) && passGlobalSearch(item));

  if (!filtered.length) {
    bodyEl.innerHTML = `<div class="empty-hint">${
      rawItems.length
        ? "当前时间/搜索筛选条件下无匹配条目（可放宽顶部时间范围查看）。"
        : "暂无数据，可点击右上角 ↻ 重试或在「设置」配置本地代理。"
    }</div>`;
    return;
  }

  const llmEnabled = isLlmConfigured();
  bodyEl.innerHTML = filtered
    .map((item) => {
      const fresh = isFreshWithin2Hours(item.publishedAt);
      const read = isRead(item.id);
      const starred = isBookmarked(item.id);
      const inPool = isInTopicPool(item.id);
      const llmState = state.llmResults[item.id];

      let statsHtml = "";
      if (item.type === "github") {
        statsHtml = `
          <div class="news-stats">
            <span class="stat-star">★ ${Number(item.stars || 0).toLocaleString()}</span>
            <span class="stat-lang">${escapeHtml(item.language || "Unknown")}</span>
            <span>Forks: ${Number(item.forks || 0).toLocaleString()}</span>
          </div>
        `;
      } else if (item.type === "hn") {
        statsHtml = `
          <div class="news-stats">
            <span>▲ ${item.points || 0} 分</span>
            <a href="${escapeHtml(item.hnUrl || item.url)}" target="_blank" rel="noopener noreferrer" style="color:#93c5fd;">
              💬 ${item.comments || 0} 评论
            </a>
            ${item.author ? `<span>by ${escapeHtml(item.author)}</span>` : ""}
          </div>
        `;
      }

      let llmHtml = "";
      if (llmState) {
        if (llmState.loading) {
          llmHtml = `<div class="llm-box">正在调用大模型生成大白话解读...</div>`;
        } else if (llmState.error) {
          llmHtml = `<div class="llm-box" style="color:#fca5a5;">${escapeHtml(llmState.error)}</div>`;
        } else {
          llmHtml = `
            <div class="llm-box">
              <div><strong>大白话翻译：</strong>${escapeHtml(llmState.plain_zh)}</div>
              <div><strong>为什么值得拍：</strong>${escapeHtml(llmState.why_shoot)}</div>
            </div>
          `;
        }
      }

      return `
        <article class="news-item ${read ? "is-read" : ""}" data-item-id="${escapeHtml(item.id)}" data-source-id="${escapeHtml(sourceId)}">
          <div class="news-top-meta">
            <div class="news-time-wrap">
              ${fresh ? '<span class="fresh-badge">刚刚/最新</span>' : ""}
              ${entry.stale ? '<span class="cached-tag">上次缓存</span>' : ""}
              <span>${escapeHtml(formatRelativeTime(item.publishedAt))}</span>
              <span>· ${escapeHtml(formatBeijingShort(item.publishedAt))}</span>
            </div>
            <span>${escapeHtml(item.sourceName)}</span>
          </div>

          <a class="news-title" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" data-action="open">
            ${escapeHtml(item.title)}
          </a>

          ${item.summary ? `<p class="news-summary">${escapeHtml(item.summary)}</p>` : ""}
          ${statsHtml}
          ${llmHtml}

          <div class="news-actions">
            <a class="action-btn" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" data-action="open">打开原文</a>
            <button class="action-btn ${inPool ? "in-pool" : ""}" data-action="pool">${inPool ? "✓ 已加选题" : "+ 加入今日选题"}</button>
            <button class="action-btn" data-action="copy">一键复制素材</button>
            ${
              item.type === "github"
                ? `<button class="action-btn gh-explain-btn" data-action="gh-explain">💡 用大白话解读这个项目值不值得讲</button>`
                : ""
            }
            ${
              llmEnabled
                ? `<button class="action-btn" data-action="llm">✨ 大白话翻译</button>`
                : ""
            }
            <button class="action-btn ${starred ? "is-starred" : ""}" data-action="star" title="收藏">${starred ? "★" : "☆"}</button>
            <button class="action-btn" data-action="read" title="切换已读">${read ? "标未读" : "标已读"}</button>
          </div>
        </article>
      `;
    })
    .join("");
}

function rerenderAllCardsFromCache() {
  for (const id of Object.keys(state.sourceCache)) {
    renderSourceCard(id);
  }
}

function rerenderVisible() {
  rerenderAllCardsFromCache();
  renderHotClusters();
}

async function loadSource(sourceId, force = false) {
  const prev = state.sourceCache[sourceId] || {};
  state.sourceCache[sourceId] = { ...prev, loading: true };
  renderSourceCard(sourceId);

  const params = {};
  if (sourceId === "hacker_news") {
    params.q = state.hnQuery;
  } else if (sourceId === "github_trending") {
    params.mode = state.ghMode;
    params.lang = state.ghLang;
    params.kw = state.ghKeyword;
  } else if ((state.userData?.gnewsGroups || []).some((g) => g.id === sourceId)) {
    params.when = state.gnewsWhen;
  }

  try {
    const res = await apiFetchSource(sourceId, params, force);
    state.sourceCache[sourceId] = { ...res, loading: false };
  } catch (err) {
    state.sourceCache[sourceId] = {
      ...prev,
      ok: false,
      loading: false,
      stale: Boolean(prev.items && prev.items.length),
      error: "本地后端连接异常，请确认雷达服务窗口未关闭",
    };
  }

  renderSourceCard(sourceId);
  renderHotClusters();
}

async function loadAllSources(force = false) {
  const { core, gnews, rss } = getAllSourceConfigs();
  const ids = [...core, ...gnews, ...rss].map((c) => c.id);
  await Promise.allSettled(ids.map((id) => loadSource(id, force)));
}

// ===== 抽屉：我的选题池 & 收藏夹 =====
function renderTopicDrawer() {
  const listEl = document.getElementById("topicPoolList");
  const pool = state.userData?.topicPool || [];
  document.getElementById("selectedTopicCount").textContent = `已勾选 ${state.selectedTopicIds.size} / 3 条`;

  if (!pool.length) {
    listEl.innerHTML = `<div class="empty-hint">选题池还是空的。<br>在左侧任意热点卡片点击「+ 加入今日选题」即可收集到这里。</div>`;
    return;
  }

  listEl.innerHTML = pool
    .map((item) => {
      const checked = state.selectedTopicIds.has(item.id);
      return `
        <div class="pool-item ${checked ? "selected" : ""}">
          <input type="checkbox" data-pool-check="${escapeHtml(item.id)}" ${checked ? "checked" : ""} style="margin-top:4px;cursor:pointer;" />
          <div class="pool-item-content">
            <a class="pool-item-title" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">
              ${escapeHtml(item.title)}
            </a>
            <div class="muted-text">
              ${escapeHtml(item.sourceName)} · ${escapeHtml(formatBeijingShort(item.publishedAt))}
            </div>
            <div class="news-actions">
              <button class="action-btn" data-pool-remove="${escapeHtml(item.id)}">移出</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderBookmarkDrawer() {
  const listEl = document.getElementById("bookmarkList");
  const bookmarks = state.userData?.bookmarks || [];
  if (!bookmarks.length) {
    listEl.innerHTML = `<div class="empty-hint">暂无收藏内容。点击任意条目的 ☆ 即可收藏。</div>`;
    return;
  }
  listEl.innerHTML = bookmarks
    .map(
      (item) => `
      <div class="pool-item">
        <div class="pool-item-content">
          <a class="pool-item-title" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">
            ${escapeHtml(item.title)}
          </a>
          <div class="muted-text">${escapeHtml(item.sourceName)} · ${escapeHtml(formatBeijingShort(item.publishedAt))}</div>
          <div class="news-actions">
            <button class="action-btn" data-bm-to-pool="${escapeHtml(item.id)}">+ 加入选题池</button>
            <button class="action-btn" data-bm-remove="${escapeHtml(item.id)}">取消收藏</button>
          </div>
        </div>
      </div>
    `
    )
    .join("");
}

function openDrawer(drawerId) {
  document.getElementById("drawerBackdrop").classList.remove("hidden");
  document.getElementById("topicDrawer").classList.add("hidden");
  document.getElementById("bookmarkDrawer").classList.add("hidden");
  document.getElementById(drawerId).classList.remove("hidden");
}

function closeDrawers() {
  document.getElementById("drawerBackdrop").classList.add("hidden");
  document.getElementById("topicDrawer").classList.add("hidden");
  document.getElementById("bookmarkDrawer").classList.add("hidden");
}

// ===== 设置弹窗（代理 / Token / 关键词 / 自定义 RSS / 可选大模型） =====
function openSettingsModal(defaultTab = "network") {
  const s = state.userData.settings || {};
  document.getElementById("proxyInput").value = s.proxyUrl || "";
  document.getElementById("githubTokenInput").value = s.githubToken || "";
  document.getElementById("refreshIntervalInput").value = s.refreshIntervalMinutes || 10;
  document.getElementById("llmBaseUrlInput").value = s.llmBaseUrl || "";
  document.getElementById("llmApiKeyInput").value = s.llmApiKey || "";
  document.getElementById("llmModelInput").value = s.llmModel || "";

  state.draftGnewsGroups = (state.userData.gnewsGroups || []).map((g) => ({ ...g }));
  state.draftCustomRss = (state.userData.customRss || []).map((r) => ({ ...r }));
  state.draftDisabledRssIds = new Set(state.userData.disabledRssIds || []);

  renderGnewsEditor();
  renderRssEditor();
  switchSettingsTab(defaultTab);
  document.getElementById("settingsModal").classList.remove("hidden");
}

function switchSettingsTab(tabName) {
  document.querySelectorAll("#settingsTabs .tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-tab") === tabName);
  });
  document.querySelectorAll(".modal-body .tab-panel").forEach((p) => {
    p.classList.toggle("active", p.getAttribute("data-panel") === tabName);
  });
}

function renderGnewsEditor() {
  const el = document.getElementById("gnewsEditorList");
  el.innerHTML = state.draftGnewsGroups
    .map(
      (g, idx) => `
      <div class="editor-row">
        <div class="editor-row-top">
          <input type="text" value="${escapeHtml(g.name)}" data-gn-name="${idx}" style="max-width:220px;font-weight:600;" />
          <button class="btn btn-xs btn-ghost" data-gn-del="${idx}">删除</button>
        </div>
        <input type="text" value="${escapeHtml(g.query)}" data-gn-query="${idx}" />
      </div>
    `
    )
    .join("");
}

function renderRssEditor() {
  const el = document.getElementById("rssEditorList");
  const builtinHtml = state.builtinRss
    .map((r) => {
      const enabled = !state.draftDisabledRssIds.has(r.id);
      return `
        <div class="editor-row">
          <div class="editor-row-top">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
              <input type="checkbox" data-builtin-rss="${escapeHtml(r.id)}" ${enabled ? "checked" : ""} style="width:auto;" />
              <strong>${escapeHtml(r.name)}</strong>
              <span class="source-badge">${escapeHtml(r.badge)}</span>
            </label>
          </div>
          <div class="muted-text" style="word-break:break-all;">${escapeHtml(r.url)}</div>
        </div>
      `;
    })
    .join("");

  const customHtml = state.draftCustomRss
    .map(
      (r, idx) => `
      <div class="editor-row">
        <div class="editor-row-top">
          <strong>${escapeHtml(r.name)} <span class="source-badge">自定义</span></strong>
          <button class="btn btn-xs btn-ghost" data-custom-rss-del="${idx}">删除</button>
        </div>
        <div class="muted-text" style="word-break:break-all;">${escapeHtml(r.url)}</div>
      </div>
    `
    )
    .join("");

  el.innerHTML = builtinHtml + customHtml;
}

function updateTopBadges() {
  const s = state.userData?.settings || {};
  const proxyBadge = document.getElementById("proxyBadge");
  if ((s.proxyUrl || "").trim()) {
    proxyBadge.textContent = `代理：${s.proxyUrl.trim()}`;
    proxyBadge.classList.add("badge-proxy");
  } else {
    proxyBadge.textContent = "直连模式";
    proxyBadge.classList.remove("badge-proxy");
  }

  document.getElementById("bookmarkCount").textContent = (state.userData?.bookmarks || []).length;
  document.getElementById("topicPoolCount").textContent = (state.userData?.topicPool || []).length;
  document.getElementById("autoRefreshToggle").checked = Boolean(s.autoRefresh);
}

function setupAutoRefreshTimer() {
  clearInterval(state.autoRefreshTimer);
  const s = state.userData?.settings || {};
  if (!s.autoRefresh) return;
  const mins = Math.max(5, Number(s.refreshIntervalMinutes || 10));
  state.autoRefreshTimer = setInterval(() => {
    loadAllSources(false);
  }, mins * 60 * 1000);
}

// ===== 全局事件委托与初始化 =====
function findItemInCache(sourceId, itemId) {
  const items = state.sourceCache[sourceId]?.items || [];
  return items.find((i) => i.id === itemId);
}

async function handleLlmSummarize(item) {
  state.llmResults[item.id] = { loading: true };
  rerenderAllCardsFromCache();
  try {
    const res = await fetch("/api/llm/summarize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: item.title,
        summary: item.summary || "",
        sourceName: item.sourceName,
        url: item.url,
      }),
    });
    const json = await res.json();
    if (json.ok) {
      state.llmResults[item.id] = { loading: false, plain_zh: json.plain_zh, why_shoot: json.why_shoot };
    } else {
      state.llmResults[item.id] = { loading: false, error: json.error || "调用失败" };
    }
  } catch {
    state.llmResults[item.id] = { loading: false, error: "请求大模型失败" };
  }
  rerenderAllCardsFromCache();
}

function bindGlobalEvents() {
  // 顶部搜索
  const searchInput = document.getElementById("globalSearch");
  const clearBtn = document.getElementById("clearSearchBtn");
  searchInput.addEventListener("input", () => {
    state.globalQuery = searchInput.value;
    clearBtn.classList.toggle("hidden", !state.globalQuery);
    rerenderVisible();
  });
  clearBtn.addEventListener("click", () => {
    searchInput.value = "";
    state.globalQuery = "";
    clearBtn.classList.add("hidden");
    rerenderVisible();
  });

  // 时间筛选
  document.querySelectorAll("#timeFilter .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#timeFilter .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.timeRange = btn.getAttribute("data-range");
      rerenderVisible();
    });
  });

  // Google News 时段切换
  document.querySelectorAll("#gnewsWhenGroup .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#gnewsWhenGroup .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.gnewsWhen = btn.getAttribute("data-when");
      (state.userData?.gnewsGroups || []).forEach((g) => loadSource(g.id, false));
    });
  });

  // 自动刷新开关
  document.getElementById("autoRefreshToggle").addEventListener("change", async (e) => {
    await apiSaveState({ settings: { autoRefresh: e.target.checked } });
    setupAutoRefreshTimer();
    showToast(e.target.checked ? "已开启自动刷新" : "已关闭自动刷新");
  });

  // 立即刷新
  document.getElementById("refreshAllBtn").addEventListener("click", () => {
    showToast("正在刷新全部数据源...");
    loadAllSources(true);
  });

  // 折叠多平台热议
  document.getElementById("toggleClusterFoldBtn").addEventListener("click", (e) => {
    state.clusterFolded = !state.clusterFolded;
    e.target.textContent = state.clusterFolded ? "展开" : "收起";
    renderHotClusters();
  });

  // 多平台热议卡片动作委托
  document.getElementById("hotClusterGrid").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cluster-action]");
    if (!btn) return;
    const id = btn.getAttribute("data-id");
    const action = btn.getAttribute("data-cluster-action");
    const cluster = state._lastClusters?.[id];
    if (!cluster) return;

    if (action === "copy") {
      copyText(buildClusterMaterialText(cluster), "已复制多平台热议素材！");
    } else if (action === "pool") {
      toggleTopicPool({
        id: cluster.id,
        title: cluster.primary.title,
        url: cluster.primary.url,
        sourceName: Array.from(cluster.sourceNames).slice(0, 4).join(" / "),
        publishedAt: cluster.latestAt,
        summary: cluster.primary.summary || "",
        isCluster: true,
        clusterCount: cluster.sourceNames.size,
        extraLinks: cluster.items.slice(1, 5).map((s) => `[${s.sourceName}] ${s.url}`),
      });
    }
  });

  // 新闻/GitHub 条目动作委托
  document.querySelector(".main-container").addEventListener("click", (e) => {
    const target = e.target.closest("[data-action]");
    if (!target) return;
    const article = target.closest(".news-item");
    if (!article) return;

    const itemId = article.getAttribute("data-item-id");
    const sourceId = article.getAttribute("data-source-id");
    const item = findItemInCache(sourceId, itemId);
    if (!item) return;

    const action = target.getAttribute("data-action");
    if (action === "open") {
      markAsRead(item.id, false);
    } else if (action === "pool") {
      toggleTopicPool(item);
    } else if (action === "copy") {
      copyText(buildSingleMaterialText(item), "已复制单条素材！");
    } else if (action === "gh-explain") {
      copyText(
        buildGithubExplainPrompt(item),
        "已复制 GitHub 大白话解读提示词，直接粘贴发给 Antigravity 即可！"
      );
    } else if (action === "star") {
      toggleBookmark(item);
    } else if (action === "read") {
      markAsRead(item.id, true);
    } else if (action === "llm") {
      handleLlmSummarize(item);
    }
  });

  // 抽屉控制
  document.getElementById("openTopicPoolBtn").addEventListener("click", () => {
    renderTopicDrawer();
    openDrawer("topicDrawer");
  });
  document.getElementById("openBookmarksBtn").addEventListener("click", () => {
    renderBookmarkDrawer();
    openDrawer("bookmarkDrawer");
  });
  document.getElementById("closeTopicDrawerBtn").addEventListener("click", closeDrawers);
  document.getElementById("closeBookmarkDrawerBtn").addEventListener("click", closeDrawers);
  document.getElementById("drawerBackdrop").addEventListener("click", closeDrawers);

  // 选题池内交互
  document.getElementById("topicPoolList").addEventListener("change", (e) => {
    const cb = e.target.closest("[data-pool-check]");
    if (!cb) return;
    const id = cb.getAttribute("data-pool-check");
    if (cb.checked) {
      if (state.selectedTopicIds.size >= 3) {
        cb.checked = false;
        showToast("每次最多勾选 3 条热点打包，聚焦主题效果最好！");
        return;
      }
      state.selectedTopicIds.add(id);
    } else {
      state.selectedTopicIds.delete(id);
    }
    renderTopicDrawer();
  });

  document.getElementById("topicPoolList").addEventListener("click", async (e) => {
    const rm = e.target.closest("[data-pool-remove]");
    if (!rm) return;
    const id = rm.getAttribute("data-pool-remove");
    const next = (state.userData.topicPool || []).filter((t) => t.id !== id);
    state.selectedTopicIds.delete(id);
    await apiSaveState({ topicPool: next });
    renderTopicDrawer();
    rerenderVisible();
  });

  document.getElementById("clearTopicPoolBtn").addEventListener("click", async () => {
    state.selectedTopicIds.clear();
    await apiSaveState({ topicPool: [] });
    document.getElementById("promptPreviewWrap").classList.add("hidden");
    renderTopicDrawer();
    rerenderVisible();
    showToast("已清空选题池");
  });

  document.getElementById("generatePromptBtn").addEventListener("click", () => {
    const pool = state.userData?.topicPool || [];
    const selected = pool.filter((t) => state.selectedTopicIds.has(t.id));
    if (!selected.length) {
      showToast("请先勾选 1～3 条热点再生成口令！");
      return;
    }
    const prompt = buildAntigravityTaskPrompt(selected);
    document.getElementById("promptPreviewText").value = prompt;
    document.getElementById("promptPreviewWrap").classList.remove("hidden");
    copyText(prompt, "已生成并复制 Antigravity 口播任务口令！");
  });

  document.getElementById("copyPromptAgainBtn").addEventListener("click", () => {
    const txt = document.getElementById("promptPreviewText").value;
    copyText(txt, "已再次复制口令！");
  });

  // 收藏夹内交互
  document.getElementById("bookmarkList").addEventListener("click", async (e) => {
    const toPool = e.target.closest("[data-bm-to-pool]");
    const rm = e.target.closest("[data-bm-remove]");
    if (toPool) {
      const id = toPool.getAttribute("data-bm-to-pool");
      const item = (state.userData.bookmarks || []).find((b) => b.id === id);
      if (item) toggleTopicPool(item);
    } else if (rm) {
      const id = rm.getAttribute("data-bm-remove");
      const item = (state.userData.bookmarks || []).find((b) => b.id === id);
      if (item) toggleBookmark(item);
    }
  });

  // 设置弹窗控制
  document.getElementById("openSettingsBtn").addEventListener("click", () => openSettingsModal("network"));
  document.getElementById("manageKeywordsBtn").addEventListener("click", () => openSettingsModal("keywords"));
  document.getElementById("manageRssBtn").addEventListener("click", () => openSettingsModal("rss"));
  document.getElementById("closeSettingsBtn").addEventListener("click", () =>
    document.getElementById("settingsModal").classList.add("hidden")
  );
  document.getElementById("cancelSettingsBtn").addEventListener("click", () =>
    document.getElementById("settingsModal").classList.add("hidden")
  );

  document.querySelectorAll("#settingsTabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchSettingsTab(btn.getAttribute("data-tab")));
  });

  // 关键词分组编辑器事件
  document.getElementById("gnewsEditorList").addEventListener("input", (e) => {
    const nIdx = e.target.getAttribute("data-gn-name");
    const qIdx = e.target.getAttribute("data-gn-query");
    if (nIdx !== null) state.draftGnewsGroups[Number(nIdx)].name = e.target.value;
    if (qIdx !== null) state.draftGnewsGroups[Number(qIdx)].query = e.target.value;
  });
  document.getElementById("gnewsEditorList").addEventListener("click", (e) => {
    const del = e.target.closest("[data-gn-del]");
    if (!del) return;
    state.draftGnewsGroups.splice(Number(del.getAttribute("data-gn-del")), 1);
    renderGnewsEditor();
  });
  document.getElementById("addGnewsGroupBtn").addEventListener("click", () => {
    const name = document.getElementById("newGnewsName").value.trim();
    const query = document.getElementById("newGnewsQuery").value.trim();
    if (!name || !query) {
      showToast("请填写分组名称和查询关键词");
      return;
    }
    state.draftGnewsGroups.push({
      id: `gnews_custom_${Date.now()}`,
      name,
      query,
      badge: "自定义雷达",
      builtin: false,
    });
    document.getElementById("newGnewsName").value = "";
    document.getElementById("newGnewsQuery").value = "";
    renderGnewsEditor();
  });

  // RSS 编辑器事件
  document.getElementById("rssEditorList").addEventListener("change", (e) => {
    const id = e.target.getAttribute("data-builtin-rss");
    if (!id) return;
    if (e.target.checked) state.draftDisabledRssIds.delete(id);
    else state.draftDisabledRssIds.add(id);
  });
  document.getElementById("rssEditorList").addEventListener("click", (e) => {
    const del = e.target.closest("[data-custom-rss-del]");
    if (!del) return;
    state.draftCustomRss.splice(Number(del.getAttribute("data-custom-rss-del")), 1);
    renderRssEditor();
  });
  document.getElementById("addRssBtn").addEventListener("click", () => {
    const name = document.getElementById("newRssName").value.trim();
    const url = document.getElementById("newRssUrl").value.trim();
    if (!name || !url || !/^https?:\/\//i.test(url)) {
      showToast("请填写名称和以 http:// 或 https:// 开头的有效 RSS 地址");
      return;
    }
    state.draftCustomRss.push({
      id: `rss_custom_${Date.now()}`,
      name,
      url,
    });
    document.getElementById("newRssName").value = "";
    document.getElementById("newRssUrl").value = "";
    renderRssEditor();
  });

  // 保存设置
  document.getElementById("saveSettingsBtn").addEventListener("click", async () => {
    const validGroups = state.draftGnewsGroups.filter((g) => g.name.trim() && g.query.trim());
    const interval = Math.max(5, Math.min(60, Number(document.getElementById("refreshIntervalInput").value) || 10));

    await apiSaveState({
      settings: {
        proxyUrl: document.getElementById("proxyInput").value.trim(),
        githubToken: document.getElementById("githubTokenInput").value.trim(),
        refreshIntervalMinutes: interval,
        llmBaseUrl: document.getElementById("llmBaseUrlInput").value.trim(),
        llmApiKey: document.getElementById("llmApiKeyInput").value.trim(),
        llmModel: document.getElementById("llmModelInput").value.trim(),
      },
      gnewsGroups: validGroups,
      customRss: state.draftCustomRss,
      disabledRssIds: Array.from(state.draftDisabledRssIds),
    });

    document.getElementById("settingsModal").classList.add("hidden");
    setupAutoRefreshTimer();
    buildBoardShells();
    loadAllSources(true);
    showToast("设置已保存，正在刷新数据源...");
  });
}

// 北京时间实时时钟
function startClock() {
  const tick = () => {
    const now = Date.now();
    const p = toBeijingParts(now);
    document.getElementById("bjClock").textContent = `北京时间 ${p.MM}-${p.dd} ${p.HH}:${p.mm}:${p.ss}`;
  };
  tick();
  setInterval(tick, 1000);
}

async function init() {
  startClock();
  bindGlobalEvents();
  try {
    const res = await apiGetState();
    state.userData = res.data;
    state.builtinRss = res.builtinRss || [];
    state.activeRss = res.activeRss || [];
    // 默认勾选选题池前 3 条方便快速生成口令
    (state.userData.topicPool || []).slice(0, 3).forEach((t) => state.selectedTopicIds.add(t.id));
    updateTopBadges();
    buildBoardShells();
    setupAutoRefreshTimer();
    await loadAllSources(false);
  } catch (err) {
    showToast("初始化失败，请确认本地后端已启动");
  }
}

init();
