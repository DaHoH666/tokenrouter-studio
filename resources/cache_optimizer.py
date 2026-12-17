"""DeepSeek cache optimizer for the TokenRouter LiteLLM proxy.

Pi has `pi-cache-optimizer`; Claude Code has nothing equivalent. This is the
proxy-side counterpart, sized for what a proxy can actually control:

1. Stable prefix. DeepSeek's context cache is a plain prefix cache: one changed
   byte near the front and the whole turn is a miss. Claude Code puts volatile
   text in the system turn (the `x-anthropic-billing-header` block, which holds
   a per-request hash). Those are stripped here, so the prefix stays identical
   across turns.
2. `prompt_cache_key` fallback. A per-conversation key derived from the stable
   prefix (sha1 of system + first user text), mirroring pi's `pi-<32 hex>`
   fallback. A key the client set is never overwritten.
3. Output-budget clamp. The model accepts 65536 output tokens; Claude Code is
   configured for 128k, which upstream answers 400. Clamped here instead.
4. Reasoning pinned to max on both wire shapes.
5. Cache accounting. DeepSeek reports `prompt_cache_hit_tokens` /
   `prompt_cache_miss_tokens`, which are not part of the OpenAI schema.
   Non-streaming responses keep them in `usage` extras, so they are read there.
   Streaming responses drop them inside LiteLLM, so the hit count is estimated
   from the longest common prefix with the previous request of the same
   conversation — the same prefix the provider's cache keys on. Records are
   tagged with their source; `ds-cache -v` shows which is which.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any

from litellm.integrations.custom_logger import CustomLogger

MAX_OUTPUT_TOKENS = 65536
STATE_DIR = Path(os.environ.get("LITELLM_CACHE_STATE_DIR", Path.home() / ".local/state/litellm-ds-cache"))
STATS_FILE = STATE_DIR / "calls.jsonl"
SUMMARY_FILE = STATE_DIR / "summary.json"
LAST_FILE = STATE_DIR / "last-request.json"

# Volatile blocks Claude Code injects into the system turn. Each one changes per
# request and would otherwise invalidate the whole prefix.
_VOLATILE_PREFIXES = ("x-anthropic-billing-header",)


def _sha1(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        out = []
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text":
                out.append(block.get("text", ""))
            elif block.get("type") == "tool_result":
                out.append(_text_of(block.get("content")))
        return "".join(out)
    return ""


def _strip_volatile(text: str) -> str:
    """Drop the per-request billing header block, keep everything else."""
    if not text:
        return text
    kept: list[str] = []
    dropping = False
    for line in text.splitlines(keepends=True):
        if any(line.lstrip().startswith(p) for p in _VOLATILE_PREFIXES):
            dropping = True
            continue
        if dropping:
            dropping = False
            if re.match(r"^\s*cch=", line):
                continue
        kept.append(line)
    return "".join(kept)


def _stable_system(data: dict) -> str:
    if "system" in data:  # Anthropic shape
        return _strip_volatile(_text_of(data["system"])).strip()
    for msg in data.get("messages") or []:
        if isinstance(msg, dict) and msg.get("role") == "system":
            return _strip_volatile(_text_of(msg.get("content"))).strip()
    return ""


def _first_user(data: dict) -> str:
    messages = data.get("messages") or []
    for msg in messages:
        if isinstance(msg, dict) and msg.get("role") == "user":
            return _text_of(msg.get("content"))[:8192]
    return ""


def _conversation_text(data: dict) -> str:
    parts = [_stable_system(data)]
    for msg in data.get("messages") or []:
        if isinstance(msg, dict):
            parts.append(_text_of(msg.get("content")))
    return "\n".join(parts)


def _flatten_usage(obj: Any, out: dict) -> None:
    if isinstance(obj, dict):
        for key in ("prompt_cache_hit_tokens", "prompt_cache_miss_tokens", "prompt_tokens", "completion_tokens"):
            if isinstance(obj.get(key), int):
                out.setdefault(key, obj[key])
        for value in obj.values():
            _flatten_usage(value, out)
    elif isinstance(obj, (list, tuple)):
        for value in obj:
            _flatten_usage(value, out)
    else:
        for attr in ("_hidden_params", "model_extra", "usage", "prompt_tokens_details"):
            value = getattr(obj, attr, None)
            if value is not None:
                _flatten_usage(value, out)


def _load_json(path: Path, default):  # noqa: ANN001
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


class DeepSeekCacheOptimizer(CustomLogger):
    def __init__(self) -> None:
        super().__init__()
        self._pending: dict[str, dict] = {}

    async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):  # noqa: ANN001
        if not isinstance(data, dict):
            return data

        # 1. Stable prefix: strip volatile system text in place (both shapes).
        if isinstance(data.get("system"), (str, list)):
            text = _strip_volatile(_text_of(data["system"]))
            if text.strip():
                data["system"] = text
        for msg in data.get("messages") or []:
            if isinstance(msg, dict) and msg.get("role") == "system":
                text = _strip_volatile(_text_of(msg.get("content")))
                if text.strip():
                    msg["content"] = text

        # 2. Clamp the output budget to what the deployment accepts.
        for key in ("max_tokens", "max_completion_tokens", "max_output_tokens"):
            value = data.get(key)
            if isinstance(value, int) and value > MAX_OUTPUT_TOKENS:
                data[key] = MAX_OUTPUT_TOKENS
        thinking = data.get("thinking")
        if isinstance(thinking, dict) and isinstance(thinking.get("budget_tokens"), int):
            if thinking["budget_tokens"] > MAX_OUTPUT_TOKENS - 1024:
                thinking["budget_tokens"] = MAX_OUTPUT_TOKENS - 1024

        # 3. Reasoning pinned to max.
        if "reasoning_effort" in data:
            data["reasoning_effort"] = "max"
        extra = data.get("extra_body")
        if isinstance(extra, dict):
            kwargs = extra.get("chat_template_kwargs")
            if isinstance(kwargs, dict):
                kwargs["thinking"] = True
                kwargs["thinking_mode"] = "thinking"
                kwargs["reasoning_effort"] = "max"

        # 4. Per-conversation cache key + the prefix snapshot used to estimate
        #    cache hits when the provider's counters are not visible.
        text = _conversation_text(data)
        key = data.get("prompt_cache_key") or ("ds-" + _sha1(_first_user(data) or text[:4096])[:32])
        data["prompt_cache_key"] = key
        meta = data.get("metadata")
        if not isinstance(meta, dict):
            meta = {}
            data["metadata"] = meta
        meta["ds_cache_key"] = key
        self._pending[key] = {"text": text, "ts": time.time()}
        return data

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):  # noqa: ANN001
        usage: dict[str, Any] = {}
        _flatten_usage(response_obj, usage)
        for key in ("complete_streaming_response", "async_complete_streaming_response", "original_response"):
            value = kwargs.get(key)
            if value is not None:
                _flatten_usage(value, usage)

        prompt_tokens = usage.get("prompt_tokens") or 0
        hit = usage.get("prompt_cache_hit_tokens")
        miss = usage.get("prompt_cache_miss_tokens")
        source = "provider"

        if hit is None:
            # Streaming: estimate from the common prefix with the previous
            # request of this conversation.
            key = "ds-" + _sha1(_first_user(kwargs))[:32] if _first_user(kwargs) else None
            curr = self._pending.get(key) if key else None
            if not curr:
                return
            if not prompt_tokens:
                # ~3.6 chars per token for this tokenizer; only used to scale
                # the prefix-overlap fraction.
                prompt_tokens = int(len(curr["text"]) / 3.6)
            prev = _load_json(LAST_FILE, {}).get(str(key)) or {}
            prev_text = prev.get("text", "")
            text = curr["text"]
            common = 0
            for a, b in zip(prev_text, text):
                if a != b:
                    break
                common += 1
            ratio = common / len(text) if text else 0.0
            hit = int(prompt_tokens * ratio)
            miss = max(prompt_tokens - hit, 0)
            source = "estimate"

        hit, miss = int(hit or 0), int(miss or 0)
        total = hit + miss
        record = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime()),
            "model": kwargs.get("model"),
            "hit": hit,
            "miss": miss,
            "hit_rate": round(hit / total, 4) if total else 0.0,
            "source": source,
        }
        try:
            STATE_DIR.mkdir(parents=True, exist_ok=True)
            with STATS_FILE.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(record) + "\n")
            summary = _load_json(SUMMARY_FILE, {"calls": 0, "hit": 0, "miss": 0})
            summary["calls"] = summary.get("calls", 0) + 1
            summary["hit"] = summary.get("hit", 0) + hit
            summary["miss"] = summary.get("miss", 0) + miss
            total_all = summary["hit"] + summary["miss"]
            summary["hit_rate"] = round(summary["hit"] / total_all, 4) if total_all else 0.0
            summary["updated"] = record["ts"]
            SUMMARY_FILE.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
            last = _load_json(LAST_FILE, {})
            for key, value in self._pending.items():
                last[str(key)] = value
            # keep the map small
            if len(last) > 64:
                for key in sorted(last, key=lambda k: last[k].get("ts", 0))[:-64]:
                    last.pop(key, None)
            LAST_FILE.write_text(json.dumps(last) + "\n", encoding="utf-8")
        except OSError:
            pass
        finally:
            for key in list(self._pending):
                if time.time() - self._pending[key].get("ts", 0) > 1800:
                    self._pending.pop(key, None)


deepseek_cache_optimizer_instance = DeepSeekCacheOptimizer()
