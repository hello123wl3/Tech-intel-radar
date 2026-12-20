# -*- coding: utf-8 -*-
"""
海外科技一手情报雷达 - 轻量级本地后端服务（纯 Python 3.12 标准库，零依赖）
运行方式：python server.py
默认地址：http://127.0.0.1:8765
"""

from __future__ import annotations

import json
import mimetypes
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from sources import (
    DEFAULT_GNEWS_GROUPS,
    DEFAULT_RSS_SOURCES,
    build_opener,
    fetch_github_trending,
    fetch_google_news,
    fetch_hacker_news,
    fetch_rss_feed,
)

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
DATA_DIR = BASE_DIR / "data"
DATA_FILE = DATA_DIR / "data.json"
CACHE_FILE = DATA_DIR / "cache.json"

HOST = os.environ.get("RADAR_HOST", "127.0.0.1")
PORT = int(os.environ.get("RADAR_PORT", "8765"))

# 缓存 TTL（秒）
TTL_HN = 5 * 60            # 5 分钟
TTL_GITHUB = 20 * 60       # 20 分钟（>15 分钟，保护免费额度）
TTL_RSS = 10 * 60          # 10 分钟
TTL_GNEWS = 10 * 60        # 10 分钟

DATA_LOCK = threading.Lock()
CACHE_LOCK = threading.Lock()


def default_user_data() -> Dict[str, Any]:
    return {
        "settings": {
            "proxyUrl": "",
            "githubToken": "",
            "autoRefresh": True,
            "refreshIntervalMinutes": 10,
            "llmBaseUrl": "",
            "llmApiKey": "",
            "llmModel": "",
        },
        "customRss": [],
        "disabledRssIds": [],
        "gnewsGroups": [dict(g) for g in DEFAULT_GNEWS_GROUPS],
        "bookmarks": [],
        "readIds": [],
        "topicPool": [],
    }


def load_user_data() -> Dict[str, Any]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    defaults = default_user_data()
    if not DATA_FILE.exists():
        save_user_data(defaults)
        return defaults
    try:
        with DATA_LOCK:
            raw = json.loads(DATA_FILE.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return defaults
        # Merge top-level and nested settings safely
        merged = dict(defaults)
        merged.update(raw)
        merged_settings = dict(defaults["settings"])
        if isinstance(raw.get("settings"), dict):
            merged_settings.update(raw["settings"])
        merged["settings"] = merged_settings
        if not isinstance(merged.get("gnewsGroups"), list) or not merged["gnewsGroups"]:
            merged["gnewsGroups"] = [dict(g) for g in DEFAULT_GNEWS_GROUPS]
        return merged
    except Exception:
        return defaults


def save_user_data(data: Dict[str, Any]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with DATA_LOCK:
        tmp = DATA_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(DATA_FILE)


class CacheStore:
    def __init__(self) -> None:
        self._mem: Dict[str, Dict[str, Any]] = {}
        self._load_disk()

    def _load_disk(self) -> None:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        if not CACHE_FILE.exists():
            return
        try:
            raw = json.loads(CACHE_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._mem = raw
        except Exception:
            self._mem = {}

    def _save_disk(self) -> None:
        try:
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            tmp = CACHE_FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps(self._mem, ensure_ascii=False), encoding="utf-8")
            tmp.replace(CACHE_FILE)
        except Exception:
            pass

    def get(self, key: str) -> Optional[Dict[str, Any]]:
        with CACHE_LOCK:
            entry = self._mem.get(key)
            return dict(entry) if entry else None

    def set(self, key: str, items: List[Dict[str, Any]]) -> Dict[str, Any]:
        entry = {
            "updatedAt": int(time.time() * 1000),
            "items": items,
        }
        with CACHE_LOCK:
            self._mem[key] = entry
            self._save_disk()
        return entry


CACHE = CacheStore()


def get_all_rss_sources(user_data: Dict[str, Any]) -> List[Dict[str, Any]]:
    disabled = set(user_data.get("disabledRssIds") or [])
    result: List[Dict[str, Any]] = []
    for src in DEFAULT_RSS_SOURCES:
        if src["id"] not in disabled:
            result.append(dict(src))
    for custom in user_data.get("customRss") or []:
        if isinstance(custom, dict) and custom.get("id") and custom.get("url"):
            result.append(
                {
                    "id": custom["id"],
                    "name": custom.get("name") or custom["url"],
                    "url": custom["url"],
                    "category": "custom_rss",
                    "badge": "自定义 RSS",
                    "builtin": False,
                }
            )
    return result


def describe_error(exc: Exception) -> str:
    if isinstance(exc, urllib.error.HTTPError):
        if exc.code == 403:
            return "HTTP 403（可能触发免费额度限制，可在设置填入 Token 或稍后重试）"
        if exc.code == 429:
            return "HTTP 429（请求过于频繁，请稍后再试）"
        return f"HTTP {exc.code}：{exc.reason}"
    if isinstance(exc, urllib.error.URLError):
        reason = str(exc.reason)
        if "timed out" in reason.lower():
            return "连接超时（如需访问海外源，请在右上角「设置」填写本地代理地址）"
        return f"网络无法连接：{reason}（可在「设置」检查本地代理）"
    if isinstance(exc, TimeoutError):
        return "请求超时（可在「设置」填写本地代理后重试）"
    return str(exc) or "拉取失败"


def fetch_with_cache(
    cache_key: str,
    ttl_seconds: int,
    force: bool,
    fetcher,
) -> Dict[str, Any]:
    now_ms = int(time.time() * 1000)
    cached = CACHE.get(cache_key)

    if not force and cached:
        age_sec = (now_ms - cached.get("updatedAt", 0)) / 1000.0
        if age_sec < ttl_seconds:
            return {
                "ok": True,
                "fromCache": True,
                "stale": False,
                "updatedAt": cached["updatedAt"],
                "ttlSeconds": ttl_seconds,
                "items": cached.get("items") or [],
                "error": None,
            }

    try:
        items = fetcher()
        entry = CACHE.set(cache_key, items)
        return {
            "ok": True,
            "fromCache": False,
            "stale": False,
            "updatedAt": entry["updatedAt"],
            "ttlSeconds": ttl_seconds,
            "items": items,
            "error": None,
        }
    except Exception as exc:
        err_msg = describe_error(exc)
        if cached:
            return {
                "ok": False,
                "fromCache": True,
                "stale": True,
                "updatedAt": cached.get("updatedAt"),
                "ttlSeconds": ttl_seconds,
                "items": cached.get("items") or [],
                "error": err_msg,
            }
        return {
            "ok": False,
            "fromCache": False,
            "stale": False,
            "updatedAt": None,
            "ttlSeconds": ttl_seconds,
            "items": [],
            "error": err_msg,
        }


def call_openai_compatible_llm(
    settings: Dict[str, Any],
    title: str,
    summary: str,
    source_name: str,
    url: str,
) -> Dict[str, Any]:
    base_url = (settings.get("llmBaseUrl") or "").strip().rstrip("/")
    api_key = (settings.get("llmApiKey") or "").strip()
    model = (settings.get("llmModel") or "").strip()
    proxy_url = settings.get("proxyUrl") or ""

    if not base_url or not api_key or not model:
        return {
            "ok": False,
            "error": "请先在右上角「设置」中填写大模型 Base URL、API Key 和模型名。",
        }

    endpoint = base_url
    if not endpoint.endswith("/chat/completions"):
        endpoint = f"{endpoint}/chat/completions"

    prompt = (
        "你是一位帮普通人看懂海外科技信息差的抖音口播策划助手。\n"
        f"来源：{source_name}\n"
        f"英文标题：{title}\n"
        f"摘要：{summary or '无'}\n"
        f"链接：{url}\n\n"
        "请严格返回 JSON 对象，不要附加 markdown 代码块，包含两个字段：\n"
        '1. "plain_zh": 用极通俗的大白话把这条新闻翻译+概括成 1~2 句中文（不超过 70 字）；\n'
        '2. "why_shoot": 一句话看懂为什么值得拍抖音口播（指出普通人关心的痛点、机会或海外信息差，不超过 60 字）。'
    )

    payload = json.dumps(
        {
            "model": model,
            "messages": [
                {"role": "system", "content": "你只输出简洁准确的简体中文 JSON。"},
                {"role": "user", "content": prompt},
            ],
            "temperature": 0.4,
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        endpoint,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "TechIntelRadar/1.0",
        },
        method="POST",
    )

    try:
        opener = build_opener(proxy_url)
        with opener.open(req, timeout=25) as resp:
            body = json.loads(resp.read().decode("utf-8", errors="replace"))
        content = (
            body.get("choices", [{}])[0]
            .get("message", {})
            .get("content", "")
            .strip()
        )
        # Strip optional markdown code fences
        if content.startswith("```"):
            content = content.strip("`")
            if content.lower().startswith("json"):
                content = content[4:].strip()
        try:
            parsed = json.loads(content)
            return {
                "ok": True,
                "plain_zh": str(parsed.get("plain_zh") or "").strip(),
                "why_shoot": str(parsed.get("why_shoot") or "").strip(),
            }
        except Exception:
            return {
                "ok": True,
                "plain_zh": content[:140],
                "why_shoot": "已生成解读（模型未返回标准 JSON，已直接展示原文）",
            }
    except Exception as exc:
        return {"ok": False, "error": f"大模型调用失败：{describe_error(exc)}"}


class RadarHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        # Keep console output clean for beginners
        pass

    def _send_json(self, obj: Any, status: int = 200) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8", errors="replace"))

    def _serve_static(self, rel_path: str) -> None:
        clean = rel_path.lstrip("/") or "index.html"
        target = (PUBLIC_DIR / clean).resolve()
        if not str(target).startswith(str(PUBLIC_DIR.resolve())) or not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return
        mime, _ = mimetypes.guess_type(str(target))
        content = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", f"{mime or 'application/octet-stream'}; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            self._send_json({"ok": True, "serverTime": int(time.time() * 1000)})
            return

        if path == "/api/state":
            data = load_user_data()
            self._send_json(
                {
                    "ok": True,
                    "data": data,
                    "builtinRss": DEFAULT_RSS_SOURCES,
                    "activeRss": get_all_rss_sources(data),
                }
            )
            return

        if path == "/api/source":
            source_id = (qs.get("id") or [""])[0].strip()
            force = (qs.get("force") or ["0"])[0] in ("1", "true", "yes")
            user_data = load_user_data()
            settings = user_data.get("settings") or {}
            proxy_url = settings.get("proxyUrl") or ""

            # 1. Hacker News
            if source_id == "hacker_news":
                q = (qs.get("q") or [""])[0].strip()
                cache_key = f"hn::{q.lower()}"
                res = fetch_with_cache(
                    cache_key,
                    TTL_HN,
                    force,
                    lambda: fetch_hacker_news(proxy_url=proxy_url, query=q, limit=25),
                )
                self._send_json(res)
                return

            # 2. GitHub Trending
            if source_id == "github_trending":
                kw = (qs.get("kw") or [""])[0].strip()
                lang = (qs.get("lang") or [""])[0].strip()
                mode = (qs.get("mode") or ["created"])[0].strip()
                token = settings.get("githubToken") or ""
                cache_key = f"gh::{mode}::{lang.lower()}::{kw.lower()}"
                res = fetch_with_cache(
                    cache_key,
                    TTL_GITHUB,
                    force,
                    lambda: fetch_github_trending(
                        proxy_url=proxy_url,
                        github_token=token,
                        keyword=kw,
                        language=lang,
                        mode=mode,
                        limit=20,
                    ),
                )
                self._send_json(res)
                return

            # 3. RSS Sources (built-in + custom)
            all_rss = {s["id"]: s for s in get_all_rss_sources(user_data)}
            if source_id in all_rss:
                src = all_rss[source_id]
                cache_key = f"rss::{src['id']}::{src['url']}"
                res = fetch_with_cache(
                    cache_key,
                    TTL_RSS,
                    force,
                    lambda: fetch_rss_feed(
                        url=src["url"],
                        source_id=src["id"],
                        source_name=src["name"],
                        proxy_url=proxy_url,
                        limit=20,
                    ),
                )
                self._send_json(res)
                return

            # 4. Google News Groups
            groups = {g["id"]: g for g in (user_data.get("gnewsGroups") or []) if g.get("id")}
            if source_id in groups:
                grp = groups[source_id]
                when = (qs.get("when") or ["1d"])[0].strip()
                cache_key = f"gnews::{grp['id']}::{when}::{grp['query']}"
                res = fetch_with_cache(
                    cache_key,
                    TTL_GNEWS,
                    force,
                    lambda: fetch_google_news(
                        group_id=grp["id"],
                        group_name=grp["name"],
                        query=grp["query"],
                        when=when,
                        proxy_url=proxy_url,
                        limit=20,
                    ),
                )
                self._send_json(res)
                return

            self._send_json({"ok": False, "error": f"未知数据源：{source_id}"}, status=404)
            return

        # Serve frontend static files
        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json_body()
        except Exception:
            self._send_json({"ok": False, "error": "请求 JSON 格式无效"}, status=400)
            return

        if path == "/api/state":
            current = load_user_data()
            for key in (
                "settings",
                "customRss",
                "disabledRssIds",
                "gnewsGroups",
                "bookmarks",
                "readIds",
                "topicPool",
            ):
                if key in body:
                    if key == "settings" and isinstance(body[key], dict):
                        merged_settings = dict(current["settings"])
                        merged_settings.update(body[key])
                        current["settings"] = merged_settings
                    else:
                        current[key] = body[key]
            save_user_data(current)
            self._send_json(
                {
                    "ok": True,
                    "data": current,
                    "activeRss": get_all_rss_sources(current),
                }
            )
            return

        if path == "/api/llm/summarize":
            user_data = load_user_data()
            res = call_openai_compatible_llm(
                settings=user_data.get("settings") or {},
                title=str(body.get("title") or ""),
                summary=str(body.get("summary") or ""),
                source_name=str(body.get("sourceName") or ""),
                url=str(body.get("url") or ""),
            )
            self._send_json(res)
            return

        self._send_json({"ok": False, "error": "接口不存在"}, status=404)


def run_server() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    load_user_data()
    server = ThreadingHTTPServer((HOST, PORT), RadarHandler)
    url = f"http://{HOST}:{PORT}"
    print("=" * 56)
    print("  海外科技一手情报雷达 已启动！")
    print(f"  请在浏览器打开：{url}")
    print("  按 Ctrl+C 或关闭此窗口即可停止服务")
    print("=" * 56, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    run_server()
