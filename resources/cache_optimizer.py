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

import contextlib
import hashlib
import json
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any, Iterator

from litellm.integrations.custom_logger import CustomLogger

MAX_OUTPUT_TOKENS = 65536
MAX_CONVERSATIONS = 64
MAX_FINGERPRINT_SEGMENTS = 1024
STATE_DIR = Path(os.environ.get("LITELLM_CACHE_STATE_DIR", Path.home() / ".local/state/litellm-ds-cache"))
STATS_FILE = STATE_DIR / "calls.jsonl"
SUMMARY_FILE = STATE_DIR / "summary.json"
LAST_FILE = STATE_DIR / "last-request.json"
LOCK_FILE = STATE_DIR / "state.lock"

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
                value = block.get("text")
                if isinstance(value, str):
                    out.append(value)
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
    messages = data.get("messages")
    if isinstance(messages, list):
        for msg in messages:
            if isinstance(msg, dict) and msg.get("role") == "system":
                return _strip_volatile(_text_of(msg.get("content"))).strip()
    return ""


def _first_user(data: dict) -> str:
    messages = data.get("messages")
    if not isinstance(messages, list):
        return ""
    for msg in messages:
        if isinstance(msg, dict) and msg.get("role") == "user":
            return _text_of(msg.get("content"))[:8192]
    return ""


def _conversation_segments(data: dict) -> list[str]:
    parts = [_stable_system(data)]
    messages = data.get("messages")
    if isinstance(messages, list):
        for msg in messages:
            if isinstance(msg, dict):
                parts.append(_text_of(msg.get("content")))
    return parts


def _segment_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:32]


def _fingerprint(segments: list[str]) -> list[list[Any]]:
    """Non-reversible snapshot: one hash + length per message segment.

    Only this fingerprint is ever written to disk; the conversation text
    itself (system prompt, messages, tool results) stays in memory.
    """
    return [[_segment_hash(seg), len(seg)] for seg in segments[:MAX_FINGERPRINT_SEGMENTS]]


def _common_prefix_len(prev_fp: Any, segments: list[str]) -> int:
    """Length of the longest common prefix, estimated from segment hashes."""
    if not isinstance(prev_fp, list):
        return 0
    total = sum(len(seg) for seg in segments) + max(len(segments) - 1, 0)
    common = 0
    for idx, seg in enumerate(segments):
        if idx >= len(prev_fp):
            break
        entry = prev_fp[idx]
        if not isinstance(entry, list) or len(entry) != 2:
            break
        digest, length = entry
        if type(length) is not int or length != len(seg) or not isinstance(digest, str):
            break
        if digest != _segment_hash(seg):
            break
        # +1 accounts for the "\n" separator that followed this segment.
        common += len(seg) + 1
    return min(common, total)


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


def _nonneg_int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return 0
    return value


def _valid_ts(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


_SOURCES = ("provider", "estimate")
_PROFILE_ID_RE = re.compile(r"^trp_[a-f0-9]{24}$")
_LEGACY_PROFILE = "legacy"
_MAX_PROFILES = 64


def _active_profile_id() -> str:
    value = os.environ.get("TR_STUDIO_PROFILE_ID", "")
    return value if isinstance(value, str) and _PROFILE_ID_RE.match(value) else _LEGACY_PROFILE


def _empty_bucket() -> dict:
    return {"calls": 0, "hit": 0, "miss": 0, "hit_rate": 0.0}


def _sanitize_bucket(raw: Any) -> dict:
    data = raw if isinstance(raw, dict) else {}
    bucket = {
        "calls": _nonneg_int(data.get("calls")),
        "hit": _nonneg_int(data.get("hit")),
        "miss": _nonneg_int(data.get("miss")),
    }
    total = bucket["hit"] + bucket["miss"]
    bucket["hit_rate"] = round(bucket["hit"] / total, 4) if total else 0.0
    updated = data.get("updated")
    if isinstance(updated, str) and len(updated) <= 40:
        bucket["updated"] = updated
    return bucket


def _bump_bucket(bucket: dict, hit: int, miss: int, updated: str) -> None:
    bucket["calls"] = _nonneg_int(bucket.get("calls")) + 1
    bucket["hit"] = _nonneg_int(bucket.get("hit")) + hit
    bucket["miss"] = _nonneg_int(bucket.get("miss")) + miss
    total = bucket["hit"] + bucket["miss"]
    bucket["hit_rate"] = round(bucket["hit"] / total, 4) if total else 0.0
    bucket["updated"] = updated


def _read_summary() -> dict:
    """Return the v2 summary, upgrading a v1 file in memory without losing totals."""
    data = _load_json(SUMMARY_FILE, None)
    if not isinstance(data, dict):
        data = {}
    summary = _sanitize_bucket(data)
    if isinstance(data.get("updated"), str) and len(data["updated"]) <= 40:
        summary["updated"] = data["updated"]
    elif "updated" in summary:
        summary.pop("updated", None)
    raw_sources = data.get("by_source") if isinstance(data.get("by_source"), dict) else {}
    summary["by_source"] = {source: _sanitize_bucket(raw_sources.get(source)) for source in _SOURCES}
    by_profile: dict[str, dict] = {}
    raw_profiles = data.get("by_profile") if isinstance(data.get("by_profile"), dict) else {}
    for profile_id, raw_bucket in list(raw_profiles.items())[:_MAX_PROFILES]:
        if not isinstance(profile_id, str) or not (
            profile_id == _LEGACY_PROFILE or _PROFILE_ID_RE.match(profile_id)
        ):
            continue
        entry = _sanitize_bucket(raw_bucket)
        nested = raw_bucket.get("by_source") if isinstance(raw_bucket, dict) else {}
        nested = nested if isinstance(nested, dict) else {}
        entry["by_source"] = {source: _sanitize_bucket(nested.get(source)) for source in _SOURCES}
        by_profile[profile_id] = entry
    summary["by_profile"] = by_profile
    summary["schema"] = 2
    return summary


def _load_last() -> dict:
    data = _load_json(LAST_FILE, None)
    if not isinstance(data, dict):
        return {}
    out: dict[str, dict] = {}
    for key, value in data.items():
        if not isinstance(key, str) or not isinstance(value, dict) or not _valid_ts(value.get("ts")):
            continue
        # Older versions stored raw conversation text under "text"; keep only
        # hash/length fingerprints so legacy plaintext is scrubbed on rewrite.
        raw_fp = value.get("segments")
        if not isinstance(raw_fp, list):
            continue
        fingerprint: list[list[Any]] = []
        valid = True
        for entry in raw_fp[:MAX_FINGERPRINT_SEGMENTS]:
            if (
                isinstance(entry, list)
                and len(entry) == 2
                and isinstance(entry[0], str)
                and type(entry[1]) is int
                and entry[1] >= 0
            ):
                fingerprint.append([entry[0], entry[1]])
            else:
                valid = False
                break
        if not valid:
            continue
        length = value.get("length")
        out[key] = {
            "ts": float(value["ts"]),
            "length": length if type(length) is int and length >= 0 else 0,
            "segments": fingerprint,
        }
    return out


def _chmod_best_effort(path: Path, mode: int) -> None:
    try:
        os.chmod(path, mode)
    except OSError:
        pass


@contextlib.contextmanager
def _state_lock() -> Iterator[None]:
    """Serialize state updates across proxy processes; degrade if no lock."""
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    _chmod_best_effort(STATE_DIR, 0o700)
    fh = open(LOCK_FILE, "a+b")  # noqa: SIM115 - held for the whole block
    _chmod_best_effort(LOCK_FILE, 0o600)
    locked = False
    try:
        try:
            if os.name == "nt":
                import msvcrt

                fh.seek(0)
                deadline = time.monotonic() + 2.0
                while True:
                    try:
                        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                        locked = True
                        break
                    except OSError:
                        if time.monotonic() >= deadline:
                            break
                        time.sleep(0.02)
            else:
                import fcntl

                fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
                locked = True
        except OSError:
            pass
        yield
    finally:
        if locked:
            try:
                if os.name == "nt":
                    import msvcrt

                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        try:
            fh.close()
        except OSError:
            pass


def _atomic_write_json(path: Path, payload: Any, indent: int | None = None) -> None:
    """Write via a temp file + fsync + os.replace so readers never see a torn file."""
    data = (json.dumps(payload, indent=indent) + "\n").encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(dir=str(STATE_DIR), prefix=path.name + ".", suffix=".tmp")
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        _chmod_best_effort(tmp, 0o600)
        for attempt in range(4):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                # Windows: a concurrent reader (e.g. the app) may hold the file.
                if attempt == 3:
                    raise
                time.sleep(0.02 * (attempt + 1))
    except BaseException:
        with contextlib.suppress(OSError):
            tmp.unlink()
        raise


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
        messages = data.get("messages")
        if isinstance(messages, list):
            for msg in messages:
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
        #    cache hits when the provider's counters are not visible. Only a
        #    hash/length fingerprint of the snapshot is persisted to disk.
        segments = _conversation_segments(data)
        joined = "\n".join(segments)
        key = data.get("prompt_cache_key") or ("ds-" + _sha1(_first_user(data) or joined[:4096])[:32])
        data["prompt_cache_key"] = key
        meta = data.get("metadata")
        if not isinstance(meta, dict):
            meta = {}
            data["metadata"] = meta
        meta["ds_cache_key"] = key
        self._pending[key] = {
            "segments": segments,
            "fingerprint": _fingerprint(segments),
            "length": len(joined),
            "ts": time.time(),
        }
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
                prompt_tokens = int(curr["length"] / 3.6)
            try:
                prev = _load_last().get(str(key)) or {}
                prev_fp = prev.get("segments") if isinstance(prev, dict) else None
                text_len = int(curr.get("length") or 0)
                common = _common_prefix_len(prev_fp, curr.get("segments") or [])
            except (ValueError, TypeError, KeyError):
                common, text_len = 0, int(curr.get("length") or 0)
            ratio = common / text_len if text_len else 0.0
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
            "profile": _active_profile_id(),
        }
        try:
            self._record(record, hit, miss)
        except (OSError, ValueError, TypeError, AttributeError, KeyError):
            # Cache statistics must never break a successful response.
            pass
        finally:
            for key in list(self._pending):
                if time.time() - self._pending[key].get("ts", 0) > 1800:
                    self._pending.pop(key, None)

    def _record(self, record: dict, hit: int, miss: int) -> None:
        with _state_lock():
            with STATS_FILE.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(record) + "\n")
            _chmod_best_effort(STATS_FILE, 0o600)
            summary = _read_summary()
            updated = record["ts"]
            source = record.get("source") if record.get("source") in _SOURCES else "provider"
            profile_id = record.get("profile")
            if not isinstance(profile_id, str) or not (
                profile_id == _LEGACY_PROFILE or _PROFILE_ID_RE.match(profile_id)
            ):
                profile_id = _LEGACY_PROFILE
            _bump_bucket(summary, hit, miss, updated)
            _bump_bucket(summary["by_source"][source], hit, miss, updated)
            profile = summary["by_profile"].get(profile_id)
            if profile is None:
                profile = _empty_bucket()
                profile["by_source"] = {name: _empty_bucket() for name in _SOURCES}
            _bump_bucket(profile, hit, miss, updated)
            _bump_bucket(profile["by_source"][source], hit, miss, updated)
            summary["by_profile"][profile_id] = profile
            if len(summary["by_profile"]) > _MAX_PROFILES:
                oldest = sorted(
                    (pid for pid in summary["by_profile"] if pid != profile_id),
                    key=lambda pid: str(summary["by_profile"][pid].get("updated", "")),
                )[: len(summary["by_profile"]) - _MAX_PROFILES]
                for pid in oldest:
                    summary["by_profile"].pop(pid, None)
            summary["schema"] = 2
            _atomic_write_json(SUMMARY_FILE, summary, indent=2)
            last = _load_last()
            for key, value in self._pending.items():
                fingerprint = value.get("fingerprint")
                if isinstance(key, str) and isinstance(fingerprint, list):
                    last[key] = {"ts": value.get("ts", 0), "length": value.get("length", 0), "segments": fingerprint}
            # keep the map small
            if len(last) > MAX_CONVERSATIONS:
                def _ts(entry: Any) -> float:
                    ts = entry.get("ts") if isinstance(entry, dict) else 0
                    return float(ts) if _valid_ts(ts) else 0.0

                for key in sorted(last, key=lambda k: _ts(last[k]))[:-MAX_CONVERSATIONS]:
                    last.pop(key, None)
            _atomic_write_json(LAST_FILE, last)


deepseek_cache_optimizer_instance = DeepSeekCacheOptimizer()
