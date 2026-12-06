// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Templates (`.tftpl`): YAML with HCL `%{ }` directives and `${ }`
// interpolations. Completion, hover and the outline work on the masked text,
// like nac-validate's mask_template(): directives become spaces and
// interpolations placeholders of the same length, so every position stays
// the same.

export interface Span {
  /** `$` for an interpolation, `%` for a directive. */
  kind: "$" | "%";
  /** Offsets of `${` and after `}`; the end of the text if not closed. */
  start: number;
  end: number;
  closed: boolean;
}

/** The interpolations and directives of a template. */
export function spans(text: string): Span[] {
  const result: Span[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("$${", i) || text.startsWith("%%{", i)) {
      i += 3;
      continue;
    }
    if (!text.startsWith("${", i) && !text.startsWith("%{", i)) {
      i++;
      continue;
    }
    const end = expressionEnd(text, i + 2);
    const kind = text[i] as "$" | "%";
    if (end < 0) {
      result.push({ kind, start: i, end: text.length, closed: false });
      break;
    }
    result.push({ kind, start: i, end, closed: true });
    i = end;
  }
  return result;
}

function expressionEnd(text: string, i: number): number {
  let depth = 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i = stringEnd(text, i + 1);
      if (i < 0) {
        return -1;
      }
      continue;
    }
    if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
    i++;
  }
  return -1;
}

function stringEnd(text: string, i: number): number {
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"') {
      return i + 1;
    }
    if (c === "\n") {
      return -1;
    }
    if ((text.startsWith("${", i) || text.startsWith("%{", i)) && text[i - 1] !== text[i]) {
      i = expressionEnd(text, i + 2);
      if (i < 0) {
        return -1;
      }
      continue;
    }
    i++;
  }
  return -1;
}

/** The template with its HCL parts masked, of the same length. */
export function maskTemplate(text: string): string {
  const masked = text.split("");
  for (const span of spans(text)) {
    if (!span.closed) {
      // Being typed: masked to the end of its line
      const lineEnd = text.indexOf("\n", span.start);
      fill(masked, span.start, lineEnd < 0 ? text.length : lineEnd, " ", " ");
      continue;
    }
    if (span.kind === "%") {
      fill(masked, span.start, span.end, " ", " ");
    } else if (inFlow(text, span.start, span.end) && span.end - span.start >= 5) {
      fill(masked, span.start, span.end, '"${', '}"');
    } else {
      fill(masked, span.start, span.end, "${", "}");
    }
  }
  return masked.join("");
}

function fill(masked: string[], start: number, end: number, first: string, last: string): void {
  for (let j = start; j < end; j++) {
    if (masked[j] !== "\n" && masked[j] !== "\r") {
      masked[j] = first === " " ? " " : "_";
    }
  }
  if (first !== " ") {
    masked.splice(start, first.length, ...first.split(""));
    masked.splice(end - last.length, last.length, ...last.split(""));
  }
}

function inFlow(text: string, start: number, end: number): boolean {
  const before = text.slice(0, start).replace(/[ \t]+$/, "");
  const after = text.slice(end).replace(/^[ \t]+/, "");
  return before.length > 0 && "[{,".includes(before[before.length - 1]) && after.length > 0 && ",]}".includes(after[0]);
}

/**
 * The names bound by the `set` directives of a template at an offset, e.g.
 * `leafs` of `%{ set leafs = [...] }`: of the directives before it, until the
 * end of their enclosing `if` or `else` branch or `for` body, as the renderer
 * binds them. Innermost and latest names first.
 */
export function setNames(text: string, offset = text.length): string[] {
  // The names of each open branch or body, the template's first
  const scopes: string[][] = [[]];
  for (const span of spans(text)) {
    if (!span.closed || span.end > offset) {
      break;
    }
    if (span.kind !== "%") {
      continue;
    }
    const content = text
      .slice(span.start + 2, span.end - 1)
      .replace(/^~/, "")
      .trimStart();
    const keyword = /^[A-Za-z_][\w-]*/.exec(content)?.[0];
    if (keyword === "if" || keyword === "for") {
      scopes.push([]);
    } else if (keyword === "else" && scopes.length > 1) {
      scopes[scopes.length - 1] = [];
    } else if ((keyword === "endif" || keyword === "endfor") && scopes.length > 1) {
      scopes.pop();
    } else if (keyword === "set") {
      const name = /^set\s+([A-Za-z_][\w-]*)\s*=/.exec(content);
      if (name) {
        scopes[scopes.length - 1].push(name[1]);
      }
    }
  }
  return [...new Set(scopes.reverse().flatMap((names) => [...names].reverse()))];
}

export interface ExpressionContext {
  kind: "$" | "%";
  /** The expression text from the opening brace to the cursor. */
  before: string;
}

/** The interpolation or directive the cursor is in, if any. */
export function expressionAt(text: string, offset: number): ExpressionContext | undefined {
  for (const span of spans(text)) {
    const inside = span.start + 2 <= offset && (span.closed ? offset < span.end : offset <= lineEnd(text, span.start));
    if (inside) {
      return { kind: span.kind, before: text.slice(span.start + 2, offset) };
    }
    if (span.start > offset) {
      break;
    }
  }
  return undefined;
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end < 0 ? text.length : end;
}

export type Member = { kind: "member"; base: (string | number)[]; prefix: string } | { kind: "name"; prefix: string };

/**
 * What is typed at the end of an expression: a name, or a member of a chain
 * like `GLOBAL.devices[0].na`. The chain's segments are names, and 0 for an
 * index; the prefix is the partial name.
 */
export function memberAt(before: string): Member | undefined {
  const chain = /([A-Za-z_][\w-]*(?:\s*\.\s*[A-Za-z_][\w-]*|\s*\[[^\][]*\])*)\s*\.\s*([A-Za-z_][\w-]*)?$/.exec(before);
  if (chain) {
    const base: (string | number)[] = [];
    for (const part of chain[1].matchAll(/([A-Za-z_][\w-]*)|\[([^\][]*)\]/g)) {
      if (part[1] !== undefined) {
        base.push(part[1]);
      } else {
        const index = part[2].trim();
        // A quoted key is a key, anything else a list position
        const key = /^"(.*)"$/.exec(index);
        base.push(key ? key[1] : 0);
      }
    }
    return { kind: "member", base, prefix: chain[2] ?? "" };
  }
  const name = /(^|[^\w.-])([A-Za-z_][\w-]*)?$/.exec(before);
  return name ? { kind: "name", prefix: name[2] ?? "" } : undefined;
}

export interface Call {
  /** The function called, e.g. `join`. */
  name: string;
  /** Which of its arguments the cursor is in, from 0. */
  argument: number;
}

/**
 * The innermost function call the end of an expression is in, e.g. `join`
 * and argument 1 for `join(", ", ` — for signature help. Commas in strings
 * and in brackets of an argument, e.g. a list, don't separate arguments.
 */
export function callAt(before: string): Call | undefined {
  // Open brackets, with the function name of each parenthesis that is a call
  const open: { bracket: string; name?: string; commas: number }[] = [];
  let i = 0;
  while (i < before.length) {
    const c = before[i];
    if (c === '"') {
      const end = stringEnd(before, i + 1);
      if (end < 0) {
        // In a string being typed: still in its call's argument
        break;
      }
      i = end;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      const name = c === "(" ? /([A-Za-z_][\w-]*)\s*$/.exec(before.slice(0, i))?.[1] : undefined;
      open.push({ bracket: c, name, commas: 0 });
    } else if (c === ")" || c === "]" || c === "}") {
      open.pop();
    } else if (c === "," && open.length) {
      open[open.length - 1].commas++;
    }
    i++;
  }
  // Inside a list or parentheses of an argument, still in that argument
  const call = [...open].reverse().find((o) => o.bracket === "(" && o.name);
  return call?.name ? { name: call.name, argument: call.commas } : undefined;
}
