#!/usr/bin/env python3
"""One-off helper used while wiring the codebase for localization.

Adds the `t` / `localized` imports and the `localized(this)` constructor call to Lit
components. Only the mechanical half — the actual string replacement is per-file and
done by hand, because deciding what is user-facing copy is a judgement call.

Kept in the repo because localizing a NEW component needs exactly the same two edits:
    python3 scripts/i18n-wire.py apps/web/src/studio/thing.ts
"""

import re
import sys
from pathlib import Path

IMPORT_T = 'import { t } from "@genui/i18n/browser";'
IMPORT_LOCALIZED = 'import { localized } from "@genui/i18n/lit";'


def add_imports(src: str, want_t: bool = True, want_localized: bool = True) -> str:
    lines = src.split("\n")
    # Insert ahead of the first import so biome's organizer has little to do; it
    # sorts the block afterwards anyway.
    first = next((i for i, l in enumerate(lines) if l.startswith("import ")), 0)
    new = []
    if want_localized and "@genui/i18n/lit" not in src:
        new.append(IMPORT_LOCALIZED)
    if want_t and '{ t } from "@genui/i18n/browser"' not in src and "@genui/i18n/browser" not in src:
        new.append(IMPORT_T)
    if not new:
        return src
    return "\n".join(lines[:first] + new + lines[first:])


def add_localized(src: str) -> str:
    """Call localized(this) in the component's constructor, creating one if needed."""
    if "localized(this)" in src:
        return src

    # An existing constructor: append the call after its super() line.
    ctor = re.search(r"\n(  constructor\([^)]*\) \{\n)(    super\([^)]*\);\n)", src)
    if ctor:
        return src[: ctor.end()] + "    localized(this);\n" + src[ctor.end() :]

    # Otherwise insert a constructor after the last @state/@property declaration,
    # which is where these classes conventionally put it. The trailing newline is a
    # lookahead, not a match: consecutive declarations share it, and consuming it
    # would make finditer skip every other field and land the constructor mid-block.
    fields = list(re.finditer(r"\n  @(?:state|property)\([^\n]*\)[^\n]*;(?=\n)", src))
    if not fields:
        return src
    at = fields[-1].end()
    return src[:at] + "\n  constructor() {\n    super();\n    localized(this);\n  }\n" + src[at:]


def main(paths: list[str]) -> int:
    for p in paths:
        path = Path(p)
        src = path.read_text()
        out = add_localized(add_imports(src))
        if out != src:
            path.write_text(out)
            print(f"wired {p}")
        else:
            print(f"unchanged {p}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
