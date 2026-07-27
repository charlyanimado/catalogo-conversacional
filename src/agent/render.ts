// Render de diffs. Compartido por Telegram y el chat web: el mismo cambio se lee
// igual en los dos lados, y hay un solo lugar donde ajustar el formato.

import { formatDelta, type Diff, type DiffOp } from "../domain/pending.ts";

/** Cuántos cambios se muestran antes de colapsar. Un diff de 25 líneas no se lee en el celular. */
const VISIBLE = 7;

const money = (n: number) => n.toFixed(2).replace(".", ",");

function line(op: DiffOp): { left: string; right: string } {
  switch (op.kind) {
    case "price": {
      const label = op.tierLabel && op.tierLabel !== "Precio" ? ` (${op.tierLabel})` : "";
      const delta = formatDelta(op.from, op.to);
      return {
        left: op.productName + label,
        right: `${op.from === null ? "—" : money(op.from)} → ${money(op.to)}${delta ? `  ${delta}` : ""}`,
      };
    }
    case "create":
      return { left: `+ ${op.name}`, right: `${money(op.amount)} / ${op.unit}` };
    case "active":
      return { left: op.productName, right: op.to ? "reactivar" : "dar de baja" };
    case "rename":
      return { left: op.from, right: `renombrar → ${op.to}` };
    case "discount":
      return {
        left: op.productName,
        right: op.enabled ? `descuento −${money(op.amount)} desde ${op.minQty}` : "sin descuento",
      };
  }
}

export type RenderedDiff = { text: string; truncated: number };

/** Bloque de texto plano con los montos alineados en columna. */
export function renderDiff(diff: Diff, opts: { all?: boolean } = {}): RenderedDiff {
  const rows = diff.ops.map(line);
  const shown = opts.all ? rows : rows.slice(0, VISIBLE);
  const width = Math.min(Math.max(0, ...shown.map((r) => r.left.length)), 28);

  const body = shown.map((r) => `${r.left.padEnd(width)}  ${r.right}`);
  const truncated = rows.length - shown.length;
  if (truncated > 0) body.push(`… ${truncated} más`);

  return { text: body.join("\n"), truncated };
}

/** Advertencias y sin-match: la parte que el humano tiene que leer de verdad. */
export function renderNotes(diff: Diff): string[] {
  const notes: string[] = [];
  for (const item of diff.unmatched) notes.push(`"${item}" no está en el catálogo`);
  for (const warning of diff.warnings) notes.push(warning);
  return notes;
}

export function countLabel(diff: Diff): string {
  const n = diff.ops.length;
  return `${n} cambio${n === 1 ? "" : "s"}`;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Mensaje de Telegram: diff en monoespaciado para que los números queden en columna. */
export function renderForTelegram(diff: Diff, opts: { all?: boolean } = {}): string {
  const { text } = renderDiff(diff, opts);
  const notes = renderNotes(diff);
  const parts = [
    `📝 <b>${countLabel(diff)} para confirmar</b>`,
    `<pre>${escapeHtml(text)}</pre>`,
  ];
  if (notes.length) {
    parts.push(`⚠️ <b>Revisar</b>\n${notes.map((n) => `• ${escapeHtml(n)}`).join("\n")}`);
  }
  return parts.join("\n\n");
}

export function renderApplied(diff: Diff, actor: string): string {
  const { text } = renderDiff(diff, { all: false });
  return [
    `✅ <b>Aplicado · ${countLabel(diff)}</b>`,
    `<pre>${escapeHtml(text)}</pre>`,
    `<i>por ${escapeHtml(actor)}</i>`,
  ].join("\n\n");
}
