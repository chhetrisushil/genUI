import type { FieldError, FormField } from "./api.js";

// ── Form validation — one implementation, two consumers ──────────────────────
// The web client runs validateForm for inline feedback before submitting; the
// server runs the SAME function as the authoritative gate (never trust the
// client). Keeping it in @genui/shared guarantees the two never drift. Pure and
// total — an author-supplied bad regex can never throw or block submission.

/** A submitted value that counts as "empty" for the purposes of `required`. */
function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

/** Validate submitted `values` against their `fields`. Returns one error per
 * violated constraint (empty array = valid). Optional fields left empty are
 * skipped; every other constraint is checked by field kind. */
export function validateForm(fields: FormField[], values: Record<string, unknown>): FieldError[] {
  const errors: FieldError[] = [];
  const add = (field: string, message: string): void => void errors.push({ field, message });

  for (const f of fields) {
    const raw = values[f.name];
    if (isEmpty(raw)) {
      if (f.required) add(f.name, `${f.label} is required.`);
      continue; // no further checks on an empty optional field
    }

    switch (f.kind) {
      case "number": {
        const n = typeof raw === "number" ? raw : Number(String(raw).trim());
        if (Number.isNaN(n)) {
          add(f.name, `${f.label} must be a number.`);
          break;
        }
        if (f.min !== undefined && n < Number(f.min))
          add(f.name, `${f.label} must be ${f.min} or more.`);
        if (f.max !== undefined && n > Number(f.max))
          add(f.name, `${f.label} must be ${f.max} or less.`);
        break;
      }
      case "date": {
        const s = String(raw);
        if (f.min !== undefined && s < String(f.min))
          add(f.name, `${f.label} must be on or after ${f.min}.`);
        if (f.max !== undefined && s > String(f.max))
          add(f.name, `${f.label} must be on or before ${f.max}.`);
        break;
      }
      case "select":
      case "multiselect": {
        const chosen = Array.isArray(raw) ? raw.map(String) : [String(raw)];
        if (f.options !== undefined && f.options.length > 0) {
          const bad = chosen.find((c) => !f.options!.includes(c));
          if (bad !== undefined) add(f.name, `"${bad}" is not a valid option for ${f.label}.`);
        }
        break;
      }
      case "text":
      case "textarea": {
        const s = String(raw);
        if (f.minLength !== undefined && s.length < f.minLength) {
          add(f.name, `${f.label} must be at least ${f.minLength} characters.`);
        }
        if (f.maxLength !== undefined && s.length > f.maxLength) {
          add(f.name, `${f.label} must be at most ${f.maxLength} characters.`);
        }
        if (f.pattern !== undefined) {
          try {
            if (!new RegExp(f.pattern).test(s))
              add(f.name, `${f.label} is not in the expected format.`);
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
  values: Record<string, unknown>
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const e of validateForm(fields, values)) if (!(e.field in map)) map[e.field] = e.message;
  return map;
}
