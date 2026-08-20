import { t } from "@genui/i18n/browser";
import { type FormField, fieldErrorMap as sharedFieldErrorMap } from "@genui/shared";
import { type TemplateResult, css, html, nothing } from "lit";
import { ifDefined } from "lit/directives/if-defined.js";

// Shared form-field rendering + value collection, used by every form surface —
// the report wizard, the "ask the analyst" clarification gate (chat-panel), and
// the form OUTPUT widget (widget-frame). One implementation means all three
// render the same field kinds and validate identically (via @genui/shared's
// validateForm). Each host pulls in `formFieldStyles` so the markup is themed
// consistently inside its own shadow root.

/**
 * @genui/shared owns the validation rules and the server runs the very same
 * function as the authoritative gate; it takes a translator so each side can render
 * the messages in its own locale. Every client caller goes through this binding, so
 * inline validation is localized without any of them having to remember.
 */
export const fieldErrorMap = (
  fields: FormField[],
  values: Record<string, unknown>
): Record<string, string> => sharedFieldErrorMap(fields, values, t);

/** Shared styles for the `.ff` field markup renderField emits. Add to a host's
 * `static styles` array alongside its own component styles. */
export const formFieldStyles = css`
  .ff {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: 14px;
  }
  .ff-label {
    font-size: 12px;
    color: var(--gx-text-dim);
  }
  .ff input,
  .ff select,
  .ff textarea {
    background: var(--gx-bg);
    border: 1px solid var(--gx-border);
    border-radius: 10px;
    color: var(--gx-text);
    font: inherit;
    padding: 9px 11px;
    outline: none;
  }
  .ff textarea {
    min-height: 64px;
    resize: vertical;
  }
  .ff select[multiple] {
    min-height: 104px;
  }
  .ff input:focus,
  .ff select:focus,
  .ff textarea:focus {
    border-color: var(--gx-accent);
    box-shadow: 0 0 0 3px var(--gx-accent-soft);
  }
  .ff.invalid input,
  .ff.invalid select,
  .ff.invalid textarea {
    border-color: #f87171;
  }
  .ff-error {
    font-size: 11px;
    color: #f87171;
  }
  .ff-check {
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }
  .ff-check input {
    width: 16px;
    height: 16px;
  }
  .ff-check .ff-label {
    order: 1;
    color: var(--gx-text);
    font-size: 13px;
  }
`;

/** Values a "multiselect" field's default preselects (comma-separated). */
function defaultList(f: FormField): string[] {
  return (f.default ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Render one field: a labelled control (carrying name=field.name) plus an
 * optional inline error message. */
export function renderField(f: FormField, error?: string): TemplateResult {
  const control = ((): TemplateResult => {
    switch (f.kind) {
      case "select":
        return html`<select name=${f.name}>
          ${(f.options ?? []).map((o) => html`<option value=${o} ?selected=${o === f.default}>${o || "—"}</option>`)}
        </select>`;
      case "multiselect": {
        const preset = new Set(defaultList(f));
        return html`<select name=${f.name} multiple>
          ${(f.options ?? []).map((o) => html`<option value=${o} ?selected=${preset.has(o)}>${o}</option>`)}
        </select>`;
      }
      case "textarea":
        return html`<textarea
          name=${f.name}
          placeholder=${f.placeholder ?? ""}
          maxlength=${ifDefined(f.maxLength)}
          .value=${f.default ?? ""}
        ></textarea>`;
      case "checkbox":
        return html`<input type="checkbox" name=${f.name} ?checked=${f.default === "true"} />`;
      case "date":
        return html`<input
          type="date"
          name=${f.name}
          min=${ifDefined(f.min as string | undefined)}
          max=${ifDefined(f.max as string | undefined)}
          .value=${f.default ?? ""}
        />`;
      case "number":
        return html`<input
          type="number"
          name=${f.name}
          placeholder=${f.placeholder ?? ""}
          min=${ifDefined(f.min as number | undefined)}
          max=${ifDefined(f.max as number | undefined)}
          .value=${f.default ?? ""}
        />`;
      default:
        return html`<input
          type="text"
          name=${f.name}
          placeholder=${f.placeholder ?? ""}
          maxlength=${ifDefined(f.maxLength)}
          .value=${f.default ?? ""}
        />`;
    }
  })();

  const checkbox = f.kind === "checkbox";
  return html`
    <label class="ff ${checkbox ? "ff-check" : ""} ${error ? "invalid" : ""}">
      ${
        checkbox
          ? html`${control}<span class="ff-label">${f.label}${f.required ? " *" : ""}</span>`
          : html`<span class="ff-label">${f.label}${f.required ? " *" : ""}</span>${control}`
      }
      ${error ? html`<span class="ff-error">${error}</span>` : nothing}
    </label>
  `;
}

/** Read submitted values back out of the rendered controls under `root`.
 * Multiselect → string[]; checkbox → boolean; everything else → trimmed string. */
export function collectFieldValues(root: ParentNode, fields: FormField[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const f of fields) {
    const el = root.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      `[name="${f.name}"]`
    );
    if (f.kind === "multiselect" && el instanceof HTMLSelectElement) {
      values[f.name] = Array.from(el.selectedOptions).map((o) => o.value);
    } else if (f.kind === "checkbox" && el instanceof HTMLInputElement) {
      values[f.name] = el.checked;
    } else {
      values[f.name] = (el?.value ?? "").trim();
    }
  }
  return values;
}
