import type { FieldError, FormField } from "./api.js";
import { type Translate, englishSource } from "./i18n.js";

// ── Form validation — one implementation, two consumers ──────────────────────
// The web client runs validateForm for inline feedback before submitting; the
// server runs the SAME function as the authoritative gate (never trust the
// client). Keeping it in @genui/shared guarantees the two never drift. Pure and
// total — an author-supplied bad regex can never throw or block submission.
//
// Messages are localized through an injected translator rather than by importing
// @genui/i18n here: this module is shared by a browser singleton-locale world and a
// server per-request-locale one, and only the caller knows which locale applies. The
// default is identity, so an un-updated caller still gets correct English.

/** A submitted value that counts as "empty" for the purposes of `required`. */
function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

/** Validate submitted `values` against their `fields`. Returns one error per
 * violated constraint (empty array = valid). Optional fields left empty are
 * skipped; every other constraint is checked by field kind. */
export function validateForm(
  fields: FormField[],
  values: Record<string, unknown>,
  t: Translate = englishSource
): FieldError[] {
  const errors: FieldError[] = [];
  const add = (field: string, message: string): void => void errors.push({ field, message });

  for (const f of fields) {
    const raw = values[f.name];
    const label = f.label;
    if (isEmpty(raw)) {
      if (f.required) add(f.name, t("{label} is required.", { label }));
      continue; // no further checks on an empty optional field
    }

    switch (f.kind) {
      case "number": {
        const n = typeof raw === "number" ? raw : Number(String(raw).trim());
        if (Number.isNaN(n)) {
          add(f.name, t("{label} must be a number.", { label }));
          break;
        }
        if (f.min !== undefined && n < Number(f.min))
          add(f.name, t("{label} must be {min} or more.", { label, min: f.min }));
        if (f.max !== undefined && n > Number(f.max))
          add(f.name, t("{label} must be {max} or less.", { label, max: f.max }));
        break;
      }
      case "date": {
        const s = String(raw);
        if (f.min !== undefined && s < String(f.min))
          add(f.name, t("{label} must be on or after {min}.", { label, min: f.min }));
        if (f.max !== undefined && s > String(f.max))
          add(f.name, t("{label} must be on or before {max}.", { label, max: f.max }));
        break;
      }
      case "select":
      case "multiselect": {
        const chosen = Array.isArray(raw) ? raw.map(String) : [String(raw)];
        if (f.options !== undefined && f.options.length > 0) {
          const bad = chosen.find((c) => !f.options!.includes(c));
          if (bad !== undefined)
            add(f.name, t('"{value}" is not a valid option for {label}.', { value: bad, label }));
        }
        break;
      }
      case "text":
      case "textarea": {
        const s = String(raw);
        if (f.minLength !== undefined && s.length < f.minLength) {
          add(
            f.name,
            t("{label} must be at least {count, plural, one {# character} other {# characters}}.", {
              label,
              count: f.minLength,
            })
          );
        }
        if (f.maxLength !== undefined && s.length > f.maxLength) {
          add(
            f.name,
            t("{label} must be at most {count, plural, one {# character} other {# characters}}.", {
              label,
              count: f.maxLength,
            })
          );
        }
        if (f.pattern !== undefined) {
          try {
            if (!new RegExp(f.pattern).test(s))
              add(f.name, t("{label} is not in the expected format.", { label }));
          } catch {
            /* an invalid author-supplied pattern never blocks submission */
          }
        }
        break;
      }
      // "checkbox": presence is covered by `required`; any set value is valid.
    }
  }
  return errors;
}

/** Collapse validateForm's list into a field→first-message map (for UI keyed by
 * field name). */
export function fieldErrorMap(
  fields: FormField[],
  values: Record<string, unknown>,
  t: Translate = englishSource
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const e of validateForm(fields, values, t)) if (!(e.field in map)) map[e.field] = e.message;
  return map;
}
