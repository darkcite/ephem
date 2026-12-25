#!/usr/bin/env python3
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright 2026 Anton (darkcite)
"""Checks the translated user guides (guide.<lang>.html) against guide.html.

Each must have the same elements in the same order, with the same ids and links, and name every
button and setting exactly as the app does in that language (app/lang/<lang>.js).

Usage: python3 tools/guides.py
"""
import html
import html.parser
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
LANGS = ["de", "es", "fr", "ru"]


class Guide(html.parser.HTMLParser):
    """The elements of a guide, and the text of its <b> and of everything else."""

    def __init__(self, text):
        super().__init__(convert_charrefs=True)
        self.tags, self.bold, self.words, self.open, self.header = [], [], [], None, False
        self.feed(text)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "header":
            self.header = True
        # The header's language line differs: each guide links to the others.
        if not (self.header and tag in ("a", "p")):
            href = re.sub(r"guide(\.\w+)?\.html", "guide.html", a.get("href", "")) if tag != "link" else ""
            self.tags.append((tag, a.get("id"), href, a.get("class"), self.getpos()[0]))
        if tag == "b":
            self.open = ""

    def handle_endtag(self, tag):
        if tag == "header":
            self.header = False
        if tag == "b" and self.open is not None:
            self.bold.append((self.open, self.getpos()[0]))
            self.open = None

    def handle_data(self, data):
        if self.open is not None:
            self.open += data
        self.words.extend(data.split())


def labels(code):
    """English label → the app's word for it, also for texts with elements in them (<0/> …)."""
    text = (ROOT / "app" / "lang" / f"{code}.js").read_text(encoding="utf-8")
    words = json.loads(text[text.index("export default ") + len("export default "):].rstrip().rstrip(";"))
    plain = lambda s: re.sub(r"\s+", " ", re.sub(r"</?\d+/?>", "", s)).strip()
    return {plain(k): plain(v) for k, v in words.items() if isinstance(v, str)}


def check(code, english):
    path = ROOT / f"guide.{code}.html"
    if not path.exists():
        return [f"{path.name}: missing"]
    text = path.read_text(encoding="utf-8")
    bad, g, words = [], Guide(text), labels(code)
    if f'<html lang="{code}">' not in text:
        bad.append(f"{path.name}: not marked as {code}")
    for a, b in zip(english.tags, g.tags):
        if a[:4] != b[:4]:
            bad.append(f"{path.name}:{b[4]}: {b[:4]} where guide.html:{a[4]} has {a[:4]}")
            break
    if len(english.tags) != len(g.tags):
        bad.append(f"{path.name}: {len(g.tags)} elements, guide.html has {len(english.tags)}")
    if len(english.bold) != len(g.bold):
        return bad + [f"{path.name}: {len(g.bold)} bold texts, guide.html has {len(english.bold)}"]
    for (a, _), (b, line) in zip(english.bold, g.bold):
        # “Settings → Name of a setting” is several labels.
        for x, y in zip(a.split("→"), b.split("→")):
            want = words.get(x.strip())
            if want and y.strip().rstrip(".").lower() != want.rstrip(".").lower():
                bad.append(f"{path.name}:{line}: “{y.strip()}”, but the app says “{want}” ({x.strip()})")
    return bad


def main():
    english = Guide((ROOT / "guide.html").read_text(encoding="utf-8"))
    bad = [b for code in LANGS for b in check(code, english)]
    print("\n".join(bad) or f"{len(LANGS)} guides match guide.html ({len(english.tags)} elements)")
    sys.exit(bool(bad))


if __name__ == "__main__":
    main()
