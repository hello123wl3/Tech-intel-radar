# -*- coding: utf-8 -*-
"""
海外科技一手情报雷达 - 数据源定义与抓取解析引擎（纯 Python 标准库，零第三方依赖）
"""

from __future__ import annotations

import concurrent.futures
import email.utils
import html
import json
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36 TechIntelRadar/1.0"
)

DEFAULT_RSS_SOURCES: List[Dict[str, Any]] = [
    {
        "id": "rss_openai",
        "name": "OpenAI News",
        "url": "https://openai.com/news/rss.xml",
        "category": "ai_official",
        "badge": "官方博客",
        "builtin": True,
    },
    {
        "id": "rss_deepmind",
        "name": "Google DeepMind",
        "url": "https://deepmind.google/blog/feed/basic/",
        "category": "ai_official",
        "badge": "官方博客",
        "builtin": True,
    },
    {
        "id": "rss_huggingface",
        "name": "Hugging Face Blog",
        "url": "https://huggingface.co/blog/feed.xml",
        "category": "ai_official",
        "badge": "开源社区",
        "builtin": True,
    },
    {
        "id": "rss_techcrunch",
        "name": "TechCrunch AI",
        "url": "https://techcrunch.com/category/artificial-intelligence/feed/",
        "category": "tech_media",
        "badge": "科技媒体",
        "builtin": True,
    },
    {
        "id": "rss_verge",
        "name": "The Verge",
        "url": "https://www.theverge.com/rss/index.xml",
        "category": "tech_media",
        "badge": "科技媒体",
        "builtin": True,
    },
    {
        "id": "rss_arstechnica",
        "name": "Ars Technica",
        "url": "https://feeds.arstechnica.com/arstechnica/index",
        "category": "tech_media",
        "badge": "深度科技",
        "builtin": True,
    },
    {
        "id": "rss_arxiv_ai",
        "name": "arXiv CS.AI",
        "url": "https://rss.arxiv.org/rss/cs.AI",
        "category": "research",
        "badge": "最新论文",
        "builtin": True,
    },
]

DEFAULT_GNEWS_GROUPS: List[Dict[str, Any]] = [
    {
        "id": "gnews_giants",
        "name": "AI 巨头公司",
        "query": 'OpenAI OR Anthropic OR "Google DeepMind" OR xAI OR NVIDIA OR "Meta AI"',
        "badge": "公司雷达",
        "builtin": True,
    },
    {
        "id": "gnews_people",
        "name": "核心人物动态",
        "query": '"Sam Altman" OR "Dario Amodei" OR "Jensen Huang" OR "Elon Musk" OR "Demis Hassabis" OR "Satya Nadella" OR "Mark Zuckerberg"',
        "badge": "人物雷达",
        "builtin": True,
    },
    {
        "id": "gnews_launches",
        "name": "开源与产品发布",
        "query": '"open source" AI launch OR "new model" OR "GitHub"',
        "badge": "发布雷达",
        "builtin": True,
    },
]


def _normalize_proxy(proxy_url: Optional[str]) -> Optional[str]:
    if not proxy_url:
        return None
    p = proxy_url.strip()
    if not p:
        return None
    if "://" not in p:
        p = "http://" + p
    return p


def build_opener(proxy_url: Optional[str] = None) -> urllib.request.OpenerDirector:
    handlers: List[Any] = []
    norm_proxy = _normalize_proxy(proxy_url)
    if norm_proxy:
        handlers.append(urllib.request.ProxyHandler({"http": norm_proxy, "https": norm_proxy}))
    ctx = ssl.create_default_context()
    handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


def http_get_bytes(
    url: str,
    proxy_url: Optional[str] = None,
    headers: Optional[Dict[str, str]] = None,
    timeout: int = 12,
) -> bytes:
    req_headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/json, application/xml, application/rss+xml, application/atom+xml, text/xml;q=0.9, */*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers, method="GET")
    opener = build_opener(proxy_url)
    with opener.open(req, timeout=timeout) as resp:
        return resp.read()


def http_get_json(
    url: str,
    proxy_url: Optional[str] = None,
    headers: Optional[Dict[str, str]] = None,
    timeout: int = 12,
) -> Any:
    raw = http_get_bytes(url, proxy_url=proxy_url, headers=headers, timeout=timeout)
    return json.loads(raw.decode("utf-8", errors="replace"))


def strip_html(text: Optional[str], max_len: int = 260) -> str:
    if not text:
        return ""
    cleaned = html.unescape(text)
    cleaned = re.sub(r"<script[\s\S]*?</script>", " ", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<style[\s\S]*?</style>", " ", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 1].rstrip() + "…"
    return cleaned


def parse_timestamp_ms(value: Any) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        if value <= 0:
            return None
        # Distinguish seconds vs milliseconds
        return int(value * 1000) if value < 1e12 else int(value)
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s:
        return None

    # 1. Try RFC 2822 (RSS pubDate)
    try:
        dt = email.utils.parsedate_to_datetime(s)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
    except Exception:
        pass

    # 2. Try ISO 8601 (Atom / GitHub / Algolia / dc:date)
    try:
        iso = s.replace("Z", "+00:00")
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        pass

    # 3. Fallback common date patterns
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d", "%a, %d %b %Y %H:%M:%S %Z"):
        try:
            dt = datetime.strptime(s, fmt).replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
        except Exception:
            continue

    return None


def _local_name(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1].lower()
    return tag.lower()


def _child_text(elem: ET.Element, names: Tuple[str, ...]) -> str:
    for child in elem:
        if _local_name(child.tag) in names:
            text = "".join(child.itertext()).strip()
            if text:
                return text
    return ""


def _atom_link(entry: ET.Element) -> str:
    fallback = ""
    for child in entry:
        if _local_name(child.tag) == "link":
            href = (child.attrib.get("href") or "").strip()
            rel = (child.attrib.get("rel") or "alternate").strip().lower()
            text_val = (child.text or "").strip()
            candidate = href or text_val
            if not candidate:
                continue
            if rel == "alternate":
                return candidate
            if not fallback:
                fallback = candidate
    return fallback


def parse_rss_or_atom(
    xml_bytes: bytes,
    source_id: str,
    source_name: str,
    is_google_news: bool = False,
    limit: int = 25,
) -> List[Dict[str, Any]]:
    # Remove potential BOM or stray leading characters before XML declaration
    text = xml_bytes.decode("utf-8", errors="replace").lstrip("\ufeff \t\r\n")
    # Fix unescaped ampersands occasionally seen in feeds
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        fixed = re.sub(r"&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)", "&amp;", text)
        root = ET.fromstring(fixed)

    root_name = _local_name(root.tag)
    items: List[Dict[str, Any]] = []

    if root_name == "feed":
        # Atom feed
        entries = [el for el in root if _local_name(el.tag) == "entry"]
        for idx, entry in enumerate(entries[:limit]):
            title = strip_html(_child_text(entry, ("title",)), max_len=240)
            url = _atom_link(entry)
            if not title or not url:
                continue
            summary = strip_html(
                _child_text(entry, ("summary", "content", "description")), max_len=260
            )
            pub_raw = _child_text(entry, ("published", "updated", "date"))
            pub_ms = parse_timestamp_ms(pub_raw)
            author = ""
            for child in entry:
                if _local_name(child.tag) == "author":
                    author = _child_text(child, ("name",)) or "".join(child.itertext()).strip()
                    break
            items.append(
                {
                    "id": f"{source_id}_{idx}_{abs(hash(url)) % 1000000}",
                    "title": title,
                    "url": url,
                    "summary": summary,
                    "sourceId": source_id,
                    "sourceName": source_name,
                    "author": author,
                    "publishedAt": pub_ms,
                    "type": "article",
                }
            )
        return items

    # RSS 2.0 (<rss><channel><item>) or RDF/RSS 1.0 (<rdf:RDF><item>, e.g. arXiv)
    raw_items: List[ET.Element] = []
    for elem in root.iter():
        if _local_name(elem.tag) == "item":
            raw_items.append(elem)

    for idx, item in enumerate(raw_items[:limit]):
        title = strip_html(_child_text(item, ("title",)), max_len=240)
        url = _child_text(item, ("link", "guid"))
        if not title or not url:
            continue

        desc_raw = _child_text(item, ("description", "encoded", "summary"))
        summary = strip_html(desc_raw, max_len=260)
        pub_raw = _child_text(item, ("pubdate", "date", "published", "updated"))
        pub_ms = parse_timestamp_ms(pub_raw)
        author = _child_text(item, ("creator", "author"))

        display_source = source_name
        if is_google_news:
            # Google News RSS includes <source>Publisher</source> and often appends " - Publisher" to title
            gn_source = _child_text(item, ("source",))
            if gn_source:
                display_source = gn_source
                suffix = f" - {gn_source}"
                if title.endswith(suffix):
                    title = title[: -len(suffix)].strip()
            # Google News descriptions often just repeat the title/link list; keep concise
            if summary.lower().startswith(title.lower()[:40]):
                summary = ""

        items.append(
            {
                "id": f"{source_id}_{idx}_{abs(hash(url)) % 1000000}",
                "title": title,
                "url": url,
                "summary": summary,
                "sourceId": source_id,
                "sourceName": display_source,
                "groupName": source_name if is_google_news else None,
                "author": author,
                "publishedAt": pub_ms,
                "type": "news" if is_google_news else "article",
            }
        )

    return items


def fetch_hacker_news(
    proxy_url: Optional[str] = None,
    query: str = "",
    limit: int = 25,
) -> List[Dict[str, Any]]:
    q = (query or "").strip()
    if q:
        # Use official Algolia HN Search API when keyword is provided
        params = urllib.parse.urlencode(
            {
                "query": q,
                "tags": "story",
                "hitsPerPage": str(limit),
            }
        )
        url = f"https://hn.algolia.com/api/v1/search_by_date?{params}"
        data = http_get_json(url, proxy_url=proxy_url, timeout=12)
        hits = data.get("hits") or []
        results: List[Dict[str, Any]] = []
        for hit in hits:
            if not hit or not hit.get("title"):
                continue
            obj_id = hit.get("objectID")
            item_url = hit.get("url") or f"https://news.ycombinator.com/item?id={obj_id}"
            results.append(
                {
                    "id": f"hn_{obj_id}",
                    "title": strip_html(hit.get("title"), 240),
                    "url": item_url,
                    "hnUrl": f"https://news.ycombinator.com/item?id={obj_id}",
                    "summary": strip_html(hit.get("story_text") or "", 220),
                    "sourceId": "hacker_news",
                    "sourceName": "Hacker News",
                    "author": hit.get("author") or "",
                    "points": hit.get("points") or 0,
                    "comments": hit.get("num_comments") or 0,
                    "publishedAt": parse_timestamp_ms(hit.get("created_at_i") or hit.get("created_at")),
                    "type": "hn",
                }
            )
        return results

    # Default: Official Firebase Top Stories API (top 25, filter null/deleted/dead)
    top_ids = http_get_json(
        "https://hacker-news.firebaseio.com/v0/topstories.json",
        proxy_url=proxy_url,
        timeout=12,
    )
    if not isinstance(top_ids, list):
        return []
    # Fetch slightly more than 25 in case some are deleted/null/job posts
    candidate_ids = top_ids[: max(limit + 8, 33)]

    def _fetch_one(item_id: int) -> Optional[Dict[str, Any]]:
        try:
            detail = http_get_json(
                f"https://hacker-news.firebaseio.com/v0/item/{item_id}.json",
                proxy_url=proxy_url,
                timeout=10,
            )
            if not isinstance(detail, dict):
                return None
            if detail.get("deleted") or detail.get("dead"):
                return None
            title = (detail.get("title") or "").strip()
            if not title:
                return None
            item_url = detail.get("url") or f"https://news.ycombinator.com/item?id={item_id}"
            return {
                "id": f"hn_{item_id}",
                "title": strip_html(title, 240),
                "url": item_url,
                "hnUrl": f"https://news.ycombinator.com/item?id={item_id}",
                "summary": strip_html(detail.get("text") or "", 220),
                "sourceId": "hacker_news",
                "sourceName": "Hacker News",
                "author": detail.get("by") or "",
                "points": detail.get("score") or 0,
                "comments": detail.get("descendants") or 0,
                "publishedAt": parse_timestamp_ms(detail.get("time")),
                "type": "hn",
            }
        except Exception:
            return None

    ordered: List[Optional[Dict[str, Any]]] = [None] * len(candidate_ids)
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
        future_map = {
            pool.submit(_fetch_one, item_id): idx
            for idx, item_id in enumerate(candidate_ids)
        }
        for fut in concurrent.futures.as_completed(future_map):
            idx = future_map[fut]
            try:
                ordered[idx] = fut.result()
            except Exception:
                ordered[idx] = None

    return [item for item in ordered if item is not None][:limit]


def fetch_github_trending(
    proxy_url: Optional[str] = None,
    github_token: Optional[str] = None,
    keyword: str = "",
    language: str = "",
    mode: str = "created",
    limit: int = 20,
) -> List[Dict[str, Any]]:
    cutoff = (datetime.now(timezone.utc) - timedelta(days=7)).strftime("%Y-%m-%d")
    qualifiers: List[str] = []

    if mode == "pushed":
        qualifiers.append(f"pushed:>{cutoff}")
        qualifiers.append("stars:>100")
    else:
        qualifiers.append(f"created:>{cutoff}")

    kw = (keyword or "").strip()
    if kw:
        qualifiers.append(kw)

    lang = (language or "").strip()
    if lang and lang.lower() != "all":
        qualifiers.append(f"language:{lang}")

    q_str = " ".join(qualifiers)
    params = urllib.parse.urlencode(
        {
            "q": q_str,
            "sort": "stars",
            "order": "desc",
            "per_page": str(limit),
        }
    )
    url = f"https://api.github.com/search/repositories?{params}"
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if github_token and github_token.strip():
        headers["Authorization"] = f"Bearer {github_token.strip()}"

    data = http_get_json(url, proxy_url=proxy_url, headers=headers, timeout=12)
    repos = data.get("items") or []
    results: List[Dict[str, Any]] = []
    for repo in repos:
        if not isinstance(repo, dict):
            continue
        full_name = repo.get("full_name") or repo.get("name") or ""
        html_url = repo.get("html_url") or ""
        if not full_name or not html_url:
            continue
        desc = strip_html(repo.get("description") or "", 240)
        topics = repo.get("topics") or []
        pub_ms = parse_timestamp_ms(
            repo.get("pushed_at") if mode == "pushed" else repo.get("created_at")
        )
        created_ms = parse_timestamp_ms(repo.get("created_at"))
        results.append(
            {
                "id": f"gh_{repo.get('id')}",
                "title": full_name,
                "repoName": full_name,
                "url": html_url,
                "readmeUrl": f"{html_url}#readme",
                "summary": desc or "暂无项目简介，点击查看仓库 README",
                "sourceId": "github_trending",
                "sourceName": "GitHub",
                "language": repo.get("language") or "Unknown",
                "stars": repo.get("stargazers_count") or 0,
                "forks": repo.get("forks_count") or 0,
                "topics": topics[:5],
                "createdAt": created_ms,
                "publishedAt": pub_ms or created_ms,
                "type": "github",
            }
        )
    return results


def fetch_rss_feed(
    url: str,
    source_id: str,
    source_name: str,
    proxy_url: Optional[str] = None,
    limit: int = 20,
) -> List[Dict[str, Any]]:
    raw = http_get_bytes(url, proxy_url=proxy_url, timeout=12)
    items = parse_rss_or_atom(
        raw,
        source_id=source_id,
        source_name=source_name,
        is_google_news=False,
        limit=limit,
    )
    # arXiv 周末休市时当日 RSS 会返回 0 条，自动回退到 arXiv 官方免费 Atom API 获取最近提交论文
    if not items and ("rss.arxiv.org" in url or source_id == "rss_arxiv_ai"):
        fallback_url = (
            f"https://export.arxiv.org/api/query?"
            f"search_query=cat:cs.AI&sortBy=submittedDate&sortOrder=descending&max_results={limit}"
        )
        fb_raw = http_get_bytes(fallback_url, proxy_url=proxy_url, timeout=12)
        items = parse_rss_or_atom(
            fb_raw,
            source_id=source_id,
            source_name=source_name,
            is_google_news=False,
            limit=limit,
        )
    return items


def fetch_google_news(
    group_id: str,
    group_name: str,
    query: str,
    when: str = "1d",
    proxy_url: Optional[str] = None,
    limit: int = 20,
) -> List[Dict[str, Any]]:
    allowed_when = {"1h", "1d", "7d"}
    w = when if when in allowed_when else "1d"
    full_q = f"({query.strip()}) when:{w}"
    encoded_q = urllib.parse.quote(full_q, safe="")
    url = f"https://news.google.com/rss/search?q={encoded_q}&hl=en-US&gl=US&ceid=US:en"
    raw = http_get_bytes(url, proxy_url=proxy_url, timeout=12)
    return parse_rss_or_atom(
        raw,
        source_id=group_id,
        source_name=group_name,
        is_google_news=True,
        limit=limit,
    )
