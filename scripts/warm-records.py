#!/usr/bin/env python3
"""Pi's cache refreshes in your own session files, counted.

Reads only what Pi records of each answer and each cache refresh (`usage` entries of kind `cache_warm`): provider,
model, times and token counts. Never a message's text, never a file name: it prints numbers only.

    python3 scripts/warm-records.py                       # every session under ~/.pi/agent/sessions
    python3 scripts/warm-records.py --since 2026-12-03    # sessions started on or after a day (an install, say)
    python3 scripts/warm-records.py --provider provimux --model claude-opus-5-5 --sessions /path/to/sessions

What to look for on a route whose cache keeps one hour (a Claude login through Provimux, pi-provimux 105.0.14 or
later): one refresh about 3240 s (54 min) after the start of the request it repeats, never 13 to an answer;
refreshes that read and write nothing; and the request after a refresh reading 80% or more of the prompt before it.
"""

import argparse
import collections
import glob
import json
import os
import statistics
import sys
from datetime import datetime


def stamp(value):
    """Seconds since the epoch from Pi's ISO timestamps or milliseconds; None where there is none."""
    if isinstance(value, (int, float)):
        return value / 1000
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def prompt(usage):
    return usage.get("input", 0) + usage.get("cacheRead", 0) + usage.get("cacheWrite", 0)


def cost(usage):
    return (usage.get("cost") or {}).get("total", 0) or 0


def rows_of(path):
    """A session's answers (A), refreshes (W) and breaks (B: compaction, branch summary, model change), in order."""
    rows = []
    with open(path, "r", errors="replace") as fh:
        for line in fh:
            # Only lines that can be one of these are parsed: a message's text is never read.
            if '"usage"' not in line and '"compaction"' not in line and '"branch_summary"' not in line \
                    and '"model_change"' not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            kind = entry.get("type")
            if kind == "usage" and entry.get("kind") == "cache_warm":
                rows.append(("W", stamp(entry.get("timestamp")), entry.get("provider"), entry.get("model"),
                             entry.get("usage") or {}, None))
            elif kind in ("compaction", "branch_summary", "model_change"):
                rows.append(("B", None, None, None, {}, None))
            elif kind == "message":
                message = entry.get("message") or {}
                if message.get("role") != "assistant" or not isinstance(message.get("usage"), dict):
                    continue
                # When the request started: the message's own timestamp; when its answer was stored: the entry's.
                rows.append(("A", stamp(entry.get("timestamp")), message.get("provider"), message.get("model"),
                             message["usage"], stamp(message.get("timestamp"))))
    return rows


def describe(values, unit="s"):
    if not values:
        return "none"
    text = f"n={len(values)} median={statistics.median(values):.1f}{unit} min={min(values):.1f} max={max(values):.1f}"
    if len(values) >= 20:
        q = statistics.quantiles(values, n=20)
        text += f" p5={q[0]:.1f} p95={q[-1]:.1f}"
    return text


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    default = os.path.join(os.environ.get("PI_CODING_AGENT_DIR") or os.path.expanduser("~/.pi/agent"), "sessions")
    parser.add_argument("--sessions", default=default, help=f"Pi's sessions folder (default {default})")
    parser.add_argument("--since", help="only sessions whose first record is on or after this ISO date or instant")
    parser.add_argument("--provider", help="only this provider (for example provimux)")
    parser.add_argument("--model", help="only this model id")
    parser.add_argument("--min-context", type=int, default=20000,
                        help="a gap is counted only after an answer of at least this many prompt tokens (20000)")
    args = parser.parse_args()

    since = stamp(args.since) if args.since else None
    if args.since and since is None:
        parser.error("--since: not an ISO date or instant")
    files = sorted(glob.glob(os.path.join(args.sessions, "*", "*.jsonl")))
    if not files:
        print(f"no session files under {args.sessions}", file=sys.stderr)
        return 1

    wanted = lambda provider, model: (args.provider in (None, provider)) and (args.model in (None, model))
    totals = collections.defaultdict(lambda: [0, 0.0])
    per_answer = collections.Counter()
    first_after = []
    spacing = []
    before_tier = collections.Counter()
    refresh_writes = collections.Counter()
    buckets = [(0, 6), (6, 54), (54, 58), (58, 62), (62, None)]
    gaps = {"no refresh between": {b: [0, 0] for b in buckets}, "a refresh between": {b: [0, 0] for b in buckets}}
    sessions = 0

    for path in files:
        rows = rows_of(path)
        times = [r[1] for r in rows if r[1] is not None]
        if not times or (since is not None and min(times) < since):
            continue
        sessions += 1
        last_answer = None   # the last answer of a wanted model, while nothing broke the cache's chain
        last_warm = None
        warms_since = 0
        for kind, at, provider, model, usage, started in rows:
            if kind == "B":
                last_answer, last_warm, warms_since = None, None, 0
                continue
            if kind == "W":
                if not wanted(provider, model):
                    continue
                totals[(provider, model)][0] += 1
                totals[(provider, model)][1] += cost(usage)
                refresh_writes["wrote" if usage.get("cacheWrite", 0) > 0 else "read only"] += 1
                if last_answer is not None:
                    # Pi times a refresh from the start of the request it repeats.
                    began = last_answer[5] if last_answer[5] is not None else last_answer[1]
                    if warms_since == 0 and at is not None and began is not None:
                        first_after.append(at - began)
                    if warms_since == 0:
                        written, hour = last_answer[4].get("cacheWrite", 0), last_answer[4].get("cacheWrite1h", 0)
                        before_tier["all 1h" if written > 0 and hour == written else "nothing written" if written == 0
                                    else "no 1h" if hour == 0 else "split"] += 1
                if last_warm is not None and at is not None:
                    spacing.append(at - last_warm)
                last_warm = at
                warms_since += 1
                continue
            # An answer.
            if not wanted(provider, model):
                last_answer, last_warm, warms_since = None, None, 0
                continue
            if last_answer is not None:
                per_answer[warms_since] += 1
                previous = last_answer[4]
                if prompt(previous) >= args.min_context and prompt(usage) > 0 and started is not None \
                        and last_answer[1] is not None:
                    gap = (started - last_answer[1]) / 60
                    hit = usage.get("cacheRead", 0) >= 0.8 * prompt(previous)
                    table = gaps["a refresh between" if warms_since else "no refresh between"]
                    for low, high in buckets:
                        if low <= gap and (high is None or gap < high):
                            table[(low, high)][0] += 1
                            table[(low, high)][1] += hit
            last_answer = (kind, at, provider, model, usage, started)
            last_warm, warms_since = None, 0
        if last_answer is not None:
            per_answer[warms_since] += 1

    print(f"sessions read: {sessions}" + (f" (started on or after {args.since})" if args.since else ""))
    count = sum(n for n, _ in totals.values())
    print(f"cache refreshes: {count}, ${sum(c for _, c in totals.values()):.2f}")
    for (provider, model), (n, c) in sorted(totals.items(), key=lambda item: -item[1][0]):
        print(f"  {provider}/{model}: {n}, ${c:.2f}")
    if count:
        print(f"refreshes that wrote cache: {dict(refresh_writes)}")
        print(f"what the answer before a run of refreshes wrote: {dict(before_tier)}")
        print(f"first refresh after the start of the request it repeats: {describe(first_after)}")
        print(f"between two refreshes: {describe(spacing)}")
    print(f"refreshes after each answer: {dict(sorted(per_answer.items()))}")
    print(f"the next request after a gap (a hit reads 80% or more of the prompt before it; "
          f"after answers of {args.min_context} prompt tokens or more):")
    for name, table in gaps.items():
        print(f"  {name}:")
        for (low, high), (n, hits) in table.items():
            print(f"    {low}-{high if high is not None else 'more'} min: {hits} hit of {n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
