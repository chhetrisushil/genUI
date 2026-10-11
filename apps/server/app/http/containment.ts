import * as fs from "node:fs";
import * as path from "node:path";

// Path containment for static serving. Two layers, both needed:
//   - lexical: the resolved path must be the root or start with `root + path.sep` (a bare
//     startsWith(root) lets the sibling `dist-x` through);
//   - physical: a symlink inside the root can point outside it, so the real path of the file must be
//     re-checked against the REAL root.

/** True when `target` is `root` or lies inside it (separator-aware). Both must be absolute. */
export function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** `path.resolve(root, rel)` when it stays inside `root`, else null. */
export function resolveInside(root: string, rel: string): string | null {
  const target = path.resolve(root, rel);
  return isInside(root, target) ? target : null;
}

/**
 * The real path of `file` when it (after following symlinks) is inside the real path of `root`.
 * null when it escapes. Rejects (ENOENT etc.) when the file or root does not exist, so callers can
 * tell "missing" from "escapes".
 */
export async function realInside(root: string, file: string): Promise<string | null> {
  const [realRoot, realFile] = await Promise.all([
    fs.promises.realpath(root),
    fs.promises.realpath(file),
  ]);
  return isInside(realRoot, realFile) ? realFile : null;
}
