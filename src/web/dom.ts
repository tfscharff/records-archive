// Small helpers for building the page without a framework.

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, unknown> | null;

/** Creates an element. `on*` attributes are listeners; true/false attributes are set as properties. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs,
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name.startsWith('on') && typeof value === 'function') {
      element.addEventListener(name.slice(2).toLowerCase(), value as EventListener);
    } else if (value === true) {
      element.setAttribute(name, '');
    } else {
      element.setAttribute(name === 'className' ? 'class' : name, String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child instanceof Node ? child : String(child));
  }
  return element;
}

/** Replaces an element's children, leaving out anything that is null or false. */
export function fill(element: HTMLElement, ...children: (Child | Child[])[]): void {
  const kept = children.flat().filter((c) => c !== null && c !== undefined && c !== false) as (Node | string | number)[];
  element.replaceChildren(...kept.map((c) => (c instanceof Node ? c : String(c))));
}

export const $ =<T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Says something to screen reader users without moving them. */
export function announce(message: string): void {
  const status = $('status');
  status.textContent = '';
  // A new text node after a pause is read even if the words are the same as last time.
  window.setTimeout(() => {
    status.textContent = message;
  }, 50);
}

/** Replaces what is shown and moves focus to its heading, so everyone lands on the new step. */
export function show(container: HTMLElement, heading: HTMLElement, ...rest: (Child | Child[])[]): void {
  heading.tabIndex = -1;
  container.replaceChildren(heading, ...(rest.flat().filter((c) => c !== null && c !== undefined && c !== false) as (Node | string)[]));
  heading.focus();
  window.scrollTo({ top: 0 });
}

let nextId = 0;
export const newId = (prefix: string) => `${prefix}-${++nextId}`;

export interface FieldOptions {
  label: string;
  hint?: string;
  type?: string;
  value?: string;
  required?: boolean;
  autocomplete?: string;
  inputmode?: string;
  maxlength?: number;
  rows?: number;
  options?: { value: string; label: string }[];
  accept?: string;
  multiple?: boolean;
}

export interface Field {
  root: HTMLElement;
  input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  /** Shows an error under the field, or clears it when given nothing. */
  error(message?: string): void;
  value(): string;
}

/** A labelled field with a hint and a place for an error, wired up for assistive technology. */
export function field(o: FieldOptions): Field {
  const id = newId('field');
  const hint = o.hint ? h('p', { class: 'field__hint', id: `${id}-hint` }, o.hint) : null;
  const problem = h('p', { class: 'field__error', id: `${id}-error`, hidden: true });
  const common = {
    id,
    'aria-describedby': [hint ? `${id}-hint` : '', `${id}-error`].filter(Boolean).join(' '),
    required: o.required,
    'aria-required': o.required ? 'true' : null,
  };
  let input: Field['input'];
  if (o.options) {
    input = h('select', common, o.options.map((opt) => h('option', { value: opt.value, selected: opt.value === o.value }, opt.label)));
  } else if (o.rows) {
    input = h('textarea', { ...common, rows: o.rows, maxlength: o.maxlength }, o.value ?? '');
  } else {
    input = h('input', {
      ...common,
      type: o.type ?? 'text',
      value: o.value,
      autocomplete: o.autocomplete,
      inputmode: o.inputmode,
      maxlength: o.maxlength,
      accept: o.accept,
      multiple: o.multiple,
    });
  }
  const label = h('label', { for: id, class: 'field__label' }, o.label, o.required ? null : h('span', { class: 'field__optional' }, ' (optional)'));
  const root = h('div', { class: 'field' }, label, hint, input, problem);
  return {
    root,
    input,
    value: () => input.value.trim(),
    error(message?: string) {
      problem.hidden = !message;
      problem.textContent = message ? `Problem: ${message}` : '';
      if (message) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    },
  };
}

/** A box that states a problem. Focus it after filling it so it is read out. */
export function problemBox(): HTMLElement {
  return h('div', { class: 'notice notice--problem', role: 'alert', tabindex: '-1', hidden: true });
}

export function showProblem(box: HTMLElement, message: string): void {
  box.hidden = false;
  box.replaceChildren(h('p', null, h('strong', null, 'There is a problem. '), message));
  box.focus();
}

/** Runs a form's work with its button turned off, showing any failure in the box. */
export async function submitting(button: HTMLButtonElement, box: HTMLElement, work: () => Promise<void>): Promise<void> {
  if (button.getAttribute('aria-disabled') === 'true') return;
  const words = button.textContent;
  button.setAttribute('aria-disabled', 'true');
  button.textContent = 'Working…';
  box.hidden = true;
  try {
    await work();
  } catch (error) {
    showProblem(box, error instanceof Error ? error.message : 'Something went wrong. Try again.');
  } finally {
    button.removeAttribute('aria-disabled');
    button.textContent = words;
  }
}
