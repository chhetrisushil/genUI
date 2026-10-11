import { expect } from "vitest";

/**
 * The wire contract after 6.3 D1a: no dashboard response carries the legacy projection. The
 * compiled Blueprint (`blueprint`, `inventory`, `dashboard`) is the only description of a page.
 *
 * Checks the body's own keys and, for a checkpoint list / history, each entry's. A response that
 * holds a Blueprint may legitimately hold the word elsewhere inside it, so this reads KEYS of the
 * envelope, not a substring of the JSON.
 */
export const LEGACY_WIRE_KEYS = ["layout", "manifest", "publicLayout", "privateManifest"] as const;

export function expectNoLegacyLayout(body: unknown, where = "response"): void {
  expect(body, where).toBeTypeOf("object");
  const envelope = body as Record<string, unknown>;
  for (const k of LEGACY_WIRE_KEYS) expect(envelope, `${where}.${k}`).not.toHaveProperty(k);
  const entries = envelope.checkpoints;
  if (Array.isArray(entries))
    for (const [i, c] of entries.entries())
      for (const k of LEGACY_WIRE_KEYS)
        expect(c, `${where}.checkpoints[${i}].${k}`).not.toHaveProperty(k);
}
