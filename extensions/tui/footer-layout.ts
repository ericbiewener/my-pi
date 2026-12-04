import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type Paint = (text: string, column: number) => string;
export interface Span {
  text: string;
  paint?: Paint;
}
export type Field = Span[];

function wrap(field: Field, width: number): Field[] {
  if (field.length === 1) {
    const [span] = field;
    return wrapTextWithAnsi(span.text, width).map(text => [{ ...span, text }]);
  }
  // Composite labels are plain text until painted. Recover each span on the
  // wrapped rows, accounting for whitespace dropped at a wrap boundary.
  const source = field.map(span => span.text).join("");
  if (visibleWidth(source) <= width) return [field];
  let offset = 0;
  return wrapTextWithAnsi(source, width).map(line => {
    const start = source.indexOf(line, offset);
    const end = start + line.length;
    offset = end;
    const parts: Field = [];
    let pos = 0;
    for (const span of field) {
      const next = pos + span.text.length;
      if (pos < end && next > start) {
        parts.push({ ...span, text: source.slice(Math.max(pos, start), Math.min(next, end)) });
      }
      pos = next;
    }
    return parts;
  });
}

function fieldWidth(field: Field) {
  return field.reduce((sum, span) => sum + visibleWidth(span.text), 0);
}

function paintRow(field: Field) {
  let column = 0;
  let line = "";
  for (const { text, paint } of field) {
    if (!text) continue;
    line += paint ? paint(text, column) : text;
    column += visibleWidth(text);
  }
  return line;
}

export function alignedRows(label: Field, fields: Field[], width: number): string[] {
  const wrapped = wrap(label, width);
  let left = wrapped.pop() ?? [];
  let leftWidth = fieldWidth(left);
  const rows = wrapped.map(paintRow);
  let right: Field = [];
  let rightWidth = 0;

  function finishRow() {
    const padding = rightWidth ? Math.max(0, width - leftWidth - rightWidth) : 0;
    rows.push(paintRow([...left, { text: " ".repeat(padding) }, ...right]));
    left = [];
    right = [];
    leftWidth = rightWidth = 0;
  }

  for (const field of fields) {
    for (const part of wrap(field, width)) {
      const size = fieldWidth(part);
      const available = leftWidth ? width - leftWidth - 2 : width;
      if ((leftWidth || rightWidth) && rightWidth + (rightWidth ? 2 : 0) + size > available) finishRow();
      if (rightWidth) {
        right.push({ text: "  " });
        rightWidth += 2;
      }
      right.push(...part);
      rightWidth += size;
    }
  }
  if (leftWidth || rightWidth) finishRow();
  return rows;
}
