// Cambios propuestos y su aplicación transaccional.
//
// Invariante del proyecto: NADA se escribe sin que una persona lo confirme.
// El agente solo puede crear filas en `pending_changes`; aplicarlas es un acto
// humano (botón en Telegram o en el chat web). No existe ninguna función que
// escriba precios sin pasar por acá.

import type pg from "pg";
import { one, q, tx } from "../db/client.ts";
import type { Business } from "./products.ts";

// ---------------------------------------------------------------------------
// Forma del diff
// ---------------------------------------------------------------------------
// Un solo shape para todos los intents: el render del chat y el aplicador
// recorren la misma lista, así agregar un intent nuevo no toca ni uno ni otro.

export type DiffOp =
  | {
      kind: "price";
      productId: number;
      productName: string;
      tier: string;
      tierLabel: string;
      from: number | null;
      to: number;
    }
  | {
      kind: "create";
      sku: string;
      name: string;
      category: string;
      unit: string;
      tier: string;
      amount: number;
    }
  | { kind: "active"; productId: number; productName: string; from: boolean; to: boolean }
  | { kind: "rename"; productId: number; from: string; to: string }
  | {
      kind: "discount";
      productId: number;
      productName: string;
      enabled: boolean;
      minQty: number;
      amount: number;
    };

export type Diff = {
  intent: string;
  summary: string;
  ops: DiffOp[];
  /**
   * Ítems que la lista sí traía pero cuyo precio ya coincidía con el vigente.
   * No van al diff (lo ensuciarían), pero hay que reportarlos: sin este dato el
   * agente ve que faltan y se inventa una explicación.
   */
  unchanged?: number;
  /** Ítems de la lista que no se pudieron mapear a un producto. */
  unmatched: string[];
  /** Saltos de precio sospechosos, duplicados, reglas que no se cumplen. */
  warnings: string[];
};

export type PendingChange = {
  id: string;
  businessId: number;
  actor: string;
  source: string;
  intent: string;
  diff: Diff;
  status: "pending" | "applied" | "cancelled" | "expired";
  expiresAt: string;
};

// ---------------------------------------------------------------------------
// Validaciones: las hace el servicio, no el LLM
// ---------------------------------------------------------------------------

/** Umbral de variación que dispara advertencia (no bloquea). */
const WARN_DELTA = 0.4;

export function validateAmount(amount: number, label = "el precio"): number {
  if (!Number.isFinite(amount)) throw new Error(`${label} no es un número válido`);
  if (amount <= 0) throw new Error(`${label} tiene que ser mayor a 0`);
  if (Math.round(amount * 100) !== amount * 100) {
    throw new Error(`${label} no puede tener más de 2 decimales`);
  }
  return Math.round(amount * 100) / 100;
}

/** Advertencia si el salto es grande. El humano decide, el sistema avisa. */
export function deltaWarning(name: string, from: number | null, to: number): string | null {
  if (from === null || from === 0) return null;
  const delta = (to - from) / from;
  if (Math.abs(delta) < WARN_DELTA) return null;
  const pct = (delta * 100).toFixed(0);
  return `${name} salta ${delta > 0 ? "+" : ""}${pct}% (${from} → ${to}). Revisar.`;
}

export function formatDelta(from: number | null, to: number): string {
  if (from === null || from === 0) return "";
  const pct = ((to - from) / from) * 100;
  if (Math.abs(pct) < 0.05) return "";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// Lecturas de apoyo
// ---------------------------------------------------------------------------

export async function currentPrice(productId: number, tier: string): Promise<number | null> {
  const row = await one<{ amount: number }>(
    `select amount from prices
      where product_id = $1 and tier = $2 and valid_to is null`,
    [productId, tier],
  );
  return row?.amount ?? null;
}

export function tierLabel(business: Business, code: string): string {
  return business.tiers.find((t) => t.code === code)?.label ?? code;
}

/** Slug ASCII para el SKU de un producto nuevo. */
export function slugify(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
}

// ---------------------------------------------------------------------------
// Ciclo de vida del pending
// ---------------------------------------------------------------------------

export async function createPending(args: {
  businessId: number;
  actor: string;
  source: string;
  diff: Diff;
  ttlMinutes?: number;
}): Promise<string> {
  const row = await one<{ id: string }>(
    `insert into pending_changes (business_id, source, actor, intent, diff_json, expires_at)
     values ($1, $2, $3, $4, $5, now() + ($6 || ' minutes')::interval)
     returning id`,
    [
      args.businessId,
      args.source,
      args.actor,
      args.diff.intent,
      JSON.stringify(args.diff),
      String(args.ttlMinutes ?? 15),
    ],
  );
  return row!.id;
}

export async function getPending(id: string): Promise<PendingChange | undefined> {
  return one<PendingChange>(
    `select id, business_id as "businessId", actor, source, intent,
            diff_json as diff, status, expires_at as "expiresAt"
       from pending_changes where id = $1`,
    [id],
  );
}

export async function listOpenPending(businessId: number): Promise<PendingChange[]> {
  return q<PendingChange>(
    `select id, business_id as "businessId", actor, source, intent,
            diff_json as diff, status, expires_at as "expiresAt"
       from pending_changes
      where business_id = $1 and status = 'pending' and expires_at > now()
      order by created_at desc limit 10`,
    [businessId],
  );
}

export async function cancelPending(id: string): Promise<boolean> {
  const row = await one<{ id: string }>(
    `update pending_changes set status = 'cancelled'
      where id = $1 and status = 'pending' returning id`,
    [id],
  );
  return Boolean(row);
}

export type ApplyResult =
  | { ok: true; applied: number; diff: Diff }
  | { ok: false; reason: "not_found" | "expired" | "already_applied" | "cancelled" };

/**
 * Aplica un pending una sola vez. El chequeo de estado va DENTRO de la
 * transacción y con `returning`, así dos taps simultáneos en Aplicar no pueden
 * escribir dos veces: el segundo no encuentra la fila en estado `pending`.
 */
export async function applyPending(id: string, actor: string): Promise<ApplyResult> {
  return tx(async (c) => {
    const claimed = await c.query<{ diff: Diff; business_id: number; source: string }>(
      `update pending_changes set status = 'applied'
        where id = $1 and status = 'pending' and expires_at > now()
        returning diff_json as diff, business_id, source`,
      [id],
    );

    if (claimed.rowCount === 0) {
      const current = await getPending(id);
      if (!current) return { ok: false, reason: "not_found" };
      if (current.status === "applied") return { ok: false, reason: "already_applied" };
      if (current.status === "cancelled") return { ok: false, reason: "cancelled" };
      await c.query(`update pending_changes set status = 'expired' where id = $1`, [id]);
      return { ok: false, reason: "expired" };
    }

    const { diff, business_id: businessId, source } = claimed.rows[0]!;
    let applied = 0;
    for (const op of diff.ops) {
      await applyOp(c, { op, businessId, actor, source });
      applied++;
    }

    return { ok: true, applied, diff };
  });
}

async function audit(
  c: pg.PoolClient,
  args: {
    businessId: number;
    productId: number | null;
    field: string;
    oldValue: string | null;
    newValue: string | null;
    actor: string;
    source: string;
  },
) {
  await c.query(
    `insert into audit_log (business_id, product_id, field, old_value, new_value, actor, source)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      args.businessId,
      args.productId,
      args.field,
      args.oldValue,
      args.newValue,
      args.actor,
      args.source,
    ],
  );
}

async function applyOp(
  c: pg.PoolClient,
  ctx: { op: DiffOp; businessId: number; actor: string; source: string },
) {
  const { op, businessId, actor, source } = ctx;

  switch (op.kind) {
    // El precio nunca se hace UPDATE: se cierra el vigente y se inserta el nuevo.
    // El índice único parcial `prices_current_uq` garantiza uno solo por tier.
    case "price": {
      await c.query(
        `update prices set valid_to = now()
          where product_id = $1 and tier = $2 and valid_to is null`,
        [op.productId, op.tier],
      );
      await c.query(
        `insert into prices (product_id, tier, amount, actor) values ($1, $2, $3, $4)`,
        [op.productId, op.tier, op.to, actor],
      );
      await c.query(`update products set updated_at = now() where id = $1`, [op.productId]);
      await audit(c, {
        businessId,
        productId: op.productId,
        field: `price:${op.tier}`,
        oldValue: op.from === null ? null : String(op.from),
        newValue: String(op.to),
        actor,
        source,
      });
      break;
    }

    case "create": {
      const created = await c.query<{ id: number }>(
        `insert into products (business_id, sku, name, category, unit, sort_order)
         values ($1, $2, $3, $4, $5, coalesce(
           (select max(sort_order) + 10 from products where business_id = $1), 10))
         returning id`,
        [businessId, op.sku, op.name, op.category, op.unit],
      );
      const productId = created.rows[0]!.id;
      await c.query(
        `insert into prices (product_id, tier, amount, actor) values ($1, $2, $3, $4)`,
        [productId, op.tier, op.amount, actor],
      );
      await audit(c, {
        businessId,
        productId,
        field: "created",
        oldValue: null,
        newValue: `${op.name} · ${op.amount}/${op.unit}`,
        actor,
        source,
      });
      break;
    }

    case "active": {
      await c.query(`update products set active = $2, updated_at = now() where id = $1`, [
        op.productId,
        op.to,
      ]);
      await audit(c, {
        businessId,
        productId: op.productId,
        field: "active",
        oldValue: String(op.from),
        newValue: String(op.to),
        actor,
        source,
      });
      break;
    }

    case "rename": {
      await c.query(`update products set name = $2, updated_at = now() where id = $1`, [
        op.productId,
        op.to,
      ]);
      await audit(c, {
        businessId,
        productId: op.productId,
        field: "name",
        oldValue: op.from,
        newValue: op.to,
        actor,
        source,
      });
      break;
    }

    case "discount": {
      if (op.enabled) {
        await c.query(
          `insert into volume_discounts (product_id, min_qty, discount_amount)
           values ($1, $2, $3)
           on conflict (product_id) do update
             set min_qty = excluded.min_qty,
                 discount_amount = excluded.discount_amount,
                 updated_at = now()`,
          [op.productId, op.minQty, op.amount],
        );
      } else {
        await c.query(`delete from volume_discounts where product_id = $1`, [op.productId]);
      }
      await audit(c, {
        businessId,
        productId: op.productId,
        field: "volume_discount",
        oldValue: op.enabled ? "off" : "on",
        newValue: op.enabled ? `${op.minQty}→−${op.amount}` : "off",
        actor,
        source,
      });
      break;
    }
  }
}
