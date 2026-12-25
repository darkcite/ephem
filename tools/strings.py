#!/usr/bin/env python3
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright 2026 Anton (darkcite)
"""The app's texts and their translations (docs/P2P-CHAT.md §17.7).

    python3 tools/strings.py --keys [LANG]   # every text as JSON; with LANG, what it lacks
    python3 tools/strings.py --check         # fails on missing, unused or damaged translations

A text is found in app/*.js as L('…'), L`… ${value}` or Ln(n, 'one', 'many'), and in app/index.html
as i18n.js reads it from the page. app/lang/<code>.js maps the English text to its translation; for
Ln, "one|many" to the list of the language's plural forms.
"""
import html.parser
import json
import pathlib
import re
import sys

APP = pathlib.Path(__file__).resolve().parent.parent / "app"
INLINE = {"a", "b", "br", "code", "em", "i", "kbd", "small", "span", "strong"}
VOID = {"br", "input", "img", "meta", "link", "hr"}
ATTRS = ("title", "placeholder", "aria-label")
FORMS = {"de": 2, "es": 3, "fr": 3, "ru": 4}  # as many as Intl.PluralRules has for the language
WORD = re.compile(r"[A-Za-z]{2}")


class Page(html.parser.HTMLParser):
    """The page as a tree: ["tag", {attributes}, [children]], text as strings."""

    def __init__(self):
        super().__init__()
        self.root = ["root", {}, []]
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = [tag, dict(attrs), []]
        self.stack[-1][2].append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_endtag(self, tag):
        if tag not in VOID:
            self.stack.pop()

    def handle_data(self, data):
        self.stack[-1][2].append(data)


def key_of(node, count):
    """The same as keyOf in app/i18n.js."""
    out = ""
    for child in node[2]:
        if isinstance(child, str):
            out += re.sub(r"\s+", " ", child)
            continue
        i = count[0]
        count[0] += 1
        inner = key_of(child, count) if child[0] in INLINE else ""
        out += f"<{i}>{inner}</{i}>" if WORD.search(inner) else f"<{i}/>"
    return out


def page_keys(node, keys):
    for child in node[2]:
        if isinstance(child, str) or child[0] in ("script", "style", "head"):
            continue
        for a in ATTRS:
            value = re.sub(r"\s+", " ", child[1].get(a) or "").strip()
            if WORD.search(value):
                keys.append(value)
        if any(isinstance(c, str) and WORD.search(c) for c in child[2]):
            keys.append(key_of(child, [0]).strip())
        page_keys(child, keys)


def unescape(s):
    return re.sub(r"\\(u\{?([0-9a-fA-F]+)\}?|.)", lambda m: chr(int(m[2], 16)) if m[2] else {"n": "\n", "t": "\t"}.get(m[1], m[1]), s)


def template(src, i):
    """A template literal from its opening backtick: (key, end)."""
    key, n, i = "", 0, i + 1
    while src[i] != "`":
        if src[i] == "\\":
            key += unescape(src[i:i + 2])
            i += 2
        elif src.startswith("${", i):
            key += f"{{{n}}}"
            n += 1
            i = expression(src, i + 2)
        else:
            key += src[i]
            i += 1
    return key, i + 1


def expression(src, i):
    """Skips `${ … }` from after the brace; returns the index after the closing one."""
    depth = 0
    while True:
        c = src[i]
        if c in "'\"":
            i = re.compile(r"(?:[^\\" + c + r"]|\\.)*" + c).match(src, i + 1).end()
            continue
        if c == "`":
            i = template(src, i)[1]
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            if not depth:
                return i + 1
            depth -= 1
        i += 1


# A text that goes to the screen without L(): `textContent = 'Some text'`, `error('Some text')`, …
BARE = re.compile(r"(?:textContent = |\? |\|\| |: |confirm\(|prompt\(|error\(|notify\(|[sS]tatus\(|\bsysLine\([^,]+, )(?:'[A-Z][a-z]+ [a-z]|`[A-Z][a-z]+ [a-z$]|\"[A-Z][a-z]+ [a-z]).*|\bL\(\".*")
QUOTED = r"'((?:[^'\\]|\\.)*)'"


def script_keys(src, keys):
    for m in re.finditer(r"\bL\(" + QUOTED + r"\)", src):
        keys.append(unescape(m[1]))
    for m in re.finditer(r"\bL`", src):
        keys.append(template(src, m.end() - 1)[0])
    for m in re.finditer(r"\bLn\([^,']+, " + QUOTED + ", " + QUOTED, src):
        keys.append(f"{unescape(m[1])}|{unescape(m[2])}")


def all_keys():
    page = Page()
    page.feed((APP / "index.html").read_text(encoding="utf-8"))
    keys = []
    page_keys(page.root, keys)
    for f in sorted(APP.glob("*.js")):
        if f.name != "i18n.js":
            script_keys(f.read_text(encoding="utf-8"), keys)
    return list(dict.fromkeys(keys))


def load(code):
    text = (APP / f"lang/{code}.js").read_text(encoding="utf-8")
    return json.loads(text[text.index("export default ") + len("export default "):].rstrip().rstrip(";"))


def marks(s):
    """What a translation must keep: values {0} and elements <0>, </0>, <0/>."""
    return sorted(re.findall(r"\{\d\}|</?\d+/?>", s))


def check(code, keys):
    words = load(code)
    bad = [f"missing: {k}" for k in keys if k not in words]
    bad += [f"unused: {k}" for k in words if k not in set(keys)]
    for k in keys:
        t = words.get(k)
        plural = "|" in k and isinstance(t, list)
        if t is None:
            continue
        if isinstance(t, list) != bool(re.fullmatch(r"[^|]+\|[^|]+", k)):
            bad.append(f"plural forms: {k}")
        elif plural:
            if len(t) != FORMS[code] or any(set(marks(x)) - set(marks(k)) for x in t):
                bad.append(f"forms or values: {k}")
        elif marks(t) != marks(k):
            bad.append(f"values or elements: {k}")
        elif k[:1].isspace() != t[:1].isspace() or k[-1:].isspace() != t[-1:].isspace():
            bad.append(f"space at the ends: {k!r}")
        # A question whose translation asks nothing is most likely another text's translation.
        if k.split("|")[-1].count("?") != (t[-1] if isinstance(t, list) else t).count("?"):
            bad.append(f"question: {k}")
    return bad


def main():
    keys = all_keys()
    if sys.argv[1:2] == ["--keys"]:
        have = load(sys.argv[2]) if len(sys.argv) > 2 else {}
        print(json.dumps([k for k in keys if k not in have], ensure_ascii=False, indent=0))
        return
    failed = False
    for f in sorted(APP.glob("*.js")):
        for i, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
            if f.name not in ("sw.js", "wipe.js") and not line.lstrip().startswith(("//", "*", "/*")) and BARE.search(line):
                failed = True
                print(f"{f.name}:{i}: not translated: {BARE.search(line)[0][:100]}")
    for f in sorted((APP / "lang").glob("*.js")):
        bad = check(f.stem, keys)
        failed |= bool(bad)
        print(f"{f.stem}: {len(keys)} texts, {len(bad)} problems", *bad[:40], sep="\n  ")
    sys.exit(failed)


if __name__ == "__main__":
    main()
