// Tools del agente.
//
// El LLM no escribe SQL ni toca la base: llama estas funciones. Las de lectura
// se ejecutan directo; las de escritura NUNCA escriben, solo dejan un
// `pending_change` con el diff para que un humano lo confirme. Esa asimetría es
// la barrera de seguridad del proyecto, y por eso vive acá y no en el prompt.

import type Anthropic from "@anthropic-ai/sdk";
import {
  findBySku,
  getProduct,
  priceHistory,
  searchProducts,
  type Business,
  type CatalogProduct,
} from "../domain/products.ts";
import {
  createPending,
  currentPrice,
  deltaWarning,
  formatDelta,
  slugify,
  tierLabel,
  validateAmount,
  type Diff,
  type DiffOp,
} from "../domain/pending.ts";
import { parsePriceList } from "./import-list.ts";

export type ToolContext = {
  business: Business;
  /** Quién pide el cambio: "tg:123456" o "web:<sesión>". Queda en el audit_log. */
  actor: string;
  source: "telegram" | "web" | "cli";
  /**
   * Los pendings creados en este turno. El transporte (bot o web) los lee para
   * dibujar los botones de confirmar, sin tener que parsear la respuesta del modelo.
   */
  pendings: string[];
};

/** Lo que devuelve una tool de escritura: nada aplicado todavía. */
export type WriteResult = {
  pending_change_id: string;
  resumen: string;
  cambios: { producto: string; campo: string; de: string; a: string }[];
  /** Ítems de la lista cuyo precio ya coincidía: no son cambios ni omisiones. */
  ya_al_dia: number;
  sin_match: string[];
  advertencias: string[];
};

export const TOOLS: Anthropic.Tool[] = [
  {
    name: "buscar_productos",
    description:
      "Busca productos del catálogo por nombre aproximado (tolera acentos y errores de tipeo) " +
      "y devuelve sus precios vigentes. Usala SIEMPRE antes de proponer un cambio: necesitás el id real.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "nombre o parte del nombre; vacío lista todo" },
        incluir_inactivos: { type: "boolean" },
      },
      required: ["query"],
    },
  },
  {
    name: "historial_precios",
    description: "Historial de precios de un producto, del más reciente al más viejo.",
    input_schema: {
      type: "object",
      properties: {
        product_id: { type: "number" },
        tier: { type: "string", description: "nivel de precio; omitir para todos" },
        limite: { type: "number" },
      },
      required: ["product_id"],
    },
  },
  {
    name: "actualizar_precio",
    description:
      "Propone cambiar el precio de un producto. NO lo aplica: devuelve un diff para confirmar.",
    input_schema: {
      type: "object",
      properties: {
        product_id: { type: "number" },
        nuevo_precio: { type: "number" },
        tier: {
          type: "string",
          description: "nivel de precio. Omitir si el producto tiene uno solo.",
        },
      },
      required: ["product_id", "nuevo_precio"],
    },
  },
  {
    name: "crear_producto",
    description: "Propone dar de alta un producto nuevo con su precio inicial.",
    input_schema: {
      type: "object",
      properties: {
        nombre: { type: "string" },
        precio: { type: "number" },
        unidad: { type: "string", description: "kg, unidad, bolsa, barra… default kg" },
        categoria: { type: "string" },
      },
      required: ["nombre", "precio"],
    },
  },
  {
    name: "cambiar_estado",
    description:
      "Propone dar de baja (active=false) o reactivar un producto. Dar de baja lo saca del catálogo " +
      "público pero conserva su historial.",
    input_schema: {
      type: "object",
      properties: { product_id: { type: "number" }, activo: { type: "boolean" } },
      required: ["product_id", "activo"],
    },
  },
  {
    name: "renombrar_producto",
    description: "Propone cambiar el nombre visible de un producto.",
    input_schema: {
      type: "object",
      properties: { product_id: { type: "number" }, nuevo_nombre: { type: "string" } },
      required: ["product_id", "nuevo_nombre"],
    },
  },
  {
    name: "importar_lista",
    description:
      "Para cuando el usuario pega una lista de precios entera (varias líneas, formato libre, " +
      "como la manda por WhatsApp). Interpreta el texto crudo, lo mapea contra el catálogo real y " +
      "devuelve un diff masivo para confirmar. Pasale el texto TAL CUAL, sin limpiarlo.",
    input_schema: {
      type: "object",
      properties: { texto_crudo: { type: "string" } },
      required: ["texto_crudo"],
    },
  },
];

// ---------------------------------------------------------------------------

const short = (p: CatalogProduct) => ({
  id: p.id,
  sku: p.sku,
  nombre: p.name,
  categoria: p.category,
  unidad: p.unit,
  activo: p.active,
  precios: p.prices.map((pr) => ({ tier: pr.tier, monto: pr.amount })),
  descuento_volumen: p.discount,
});

/** Error que el agente puede leer y corregir por su cuenta (reintentando la tool). */
class ToolError extends Error {}

async function requireProduct(ctx: ToolContext, id: unknown): Promise<CatalogProduct> {
  const productId = Number(id);
  if (!Number.isInteger(productId)) throw new ToolError("product_id tiene que ser un entero");
  const product = await getProduct(ctx.business, productId);
  if (!product) {
    throw new ToolError(
      `no existe el producto ${productId} en este negocio. Usá buscar_productos para conseguir el id correcto.`,
    );
  }
  return product;
}

/** Resuelve a qué nivel de precio aplica el cambio, sin adivinar cuando hay varios. */
function resolveTier(product: CatalogProduct, business: Business, requested?: string): string {
  if (requested) {
    const known = business.tiers.some((t) => t.code === requested) || requested === "retail";
    if (!known) {
      throw new ToolError(
        `el nivel "${requested}" no existe. Niveles de este negocio: ${business.tiers
          .map((t) => `${t.code} (${t.label})`)
          .join(", ")}`,
      );
    }
    return requested;
  }
  if (product.prices.length === 1) return product.prices[0]!.tier;
  if (product.prices.length === 0) return business.tiers[0]?.code ?? "retail";
  throw new ToolError(
    `"${product.name}" tiene ${product.prices.length} niveles de precio (${product.prices
      .map((p) => p.tier)
      .join(", ")}). Preguntale al usuario cuál quiere cambiar o indicá el tier.`,
  );
}

async function toWriteResult(ctx: ToolContext, diff: Diff): Promise<WriteResult> {
  const id = await createPending({
    businessId: ctx.business.id,
    actor: ctx.actor,
    source: ctx.source,
    diff,
  });
  ctx.pendings.push(id);
  return {
    pending_change_id: id,
    resumen: diff.summary,
    cambios: diff.ops.map(describeOp),
    ya_al_dia: diff.unchanged ?? 0,
    sin_match: diff.unmatched,
    advertencias: diff.warnings,
  };
}

export function describeOp(op: DiffOp): {
  producto: string;
  campo: string;
  de: string;
  a: string;
} {
  switch (op.kind) {
    case "price":
      return {
        producto: op.productName,
        campo: op.tierLabel,
        de: op.from === null ? "—" : op.from.toFixed(2),
        a: op.to.toFixed(2),
      };
    case "create":
      return { producto: op.name, campo: "nuevo", de: "—", a: `${op.amount.toFixed(2)}/${op.unit}` };
    case "active":
      return {
        producto: op.productName,
        campo: "estado",
        de: op.from ? "activo" : "inactivo",
        a: op.to ? "activo" : "inactivo",
      };
    case "rename":
      return { producto: op.from, campo: "nombre", de: op.from, a: op.to };
    case "discount":
      return {
        producto: op.productName,
        campo: "descuento",
        de: op.enabled ? "off" : `desde ${op.minQty}`,
        a: op.enabled ? `−${op.amount} desde ${op.minQty}` : "off",
      };
  }
}

// ---------------------------------------------------------------------------
// Ejecución
// ---------------------------------------------------------------------------

type Handler = (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

const HANDLERS: Record<string, Handler> = {
  async buscar_productos(input, ctx) {
    const query = String(input.query ?? "").trim();
    const includeInactive = Boolean(input.incluir_inactivos);
    const products = query
      ? await searchProducts(ctx.business, query, { includeInactive, limit: 8 })
      : [];
    if (!query) {
      const { listCatalog } = await import("../domain/products.ts");
      return { productos: (await listCatalog(ctx.business, { includeInactive })).map(short) };
    }
    if (products.length === 0) {
      return {
        productos: [],
        nota: `nada parecido a "${query}". No inventes: decile al usuario que no está y ofrecé lo más cercano si hay algo.`,
      };
    }
    return { productos: products.map(short) };
  },

  async historial_precios(input, ctx) {
    const product = await requireProduct(ctx, input.product_id);
    const history = await priceHistory(product.id, {
      tier: input.tier ? String(input.tier) : undefined,
      limit: Math.min(Number(input.limite ?? 8), 20),
    });
    return {
      producto: product.name,
      historial: history.map((h) => ({
        tier: h.tier,
        monto: h.amount,
        desde: h.validFrom,
        hasta: h.validTo,
        vigente: h.validTo === null,
        por: h.actor,
      })),
    };
  },

  async actualizar_precio(input, ctx) {
    const product = await requireProduct(ctx, input.product_id);
    const tier = resolveTier(product, ctx.business, input.tier ? String(input.tier) : undefined);
    const amount = validateAmount(Number(input.nuevo_precio));
    const from = await currentPrice(product.id, tier);

    if (from === amount) {
      return {
        sin_cambios: true,
        nota: `${product.name} ya está en ${amount}. No hay nada que cambiar.`,
      };
    }

    const label = tierLabel(ctx.business, tier);
    const op: DiffOp = {
      kind: "price",
      productId: product.id,
      productName: product.name,
      tier,
      tierLabel: label,
      from,
      to: amount,
    };
    const warn = deltaWarning(product.name, from, amount);

    return toWriteResult(ctx, {
      intent: "update_price",
      summary: `1 precio cambia · ${product.name} ${from ?? "—"} → ${amount} ${formatDelta(from, amount)}`.trim(),
      ops: [op],
      unmatched: [],
      warnings: warn ? [warn] : [],
    });
  },

  async crear_producto(input, ctx) {
    const name = String(input.nombre ?? "").trim();
    if (name.length < 2) throw new ToolError("el nombre es obligatorio");
    const amount = validateAmount(Number(input.precio));
    const unit = String(input.unidad ?? "kg").trim() || "kg";
    const category = String(input.categoria ?? "general").trim() || "general";
    const sku = slugify(name);
    if (!sku) throw new ToolError("el nombre no genera un SKU válido");

    const warnings: string[] = [];
    if (await findBySku(ctx.business, sku)) {
      throw new ToolError(
        `ya existe un producto con SKU "${sku}". Si querés cambiarle el precio, usá actualizar_precio.`,
      );
    }
    const similar = await searchProducts(ctx.business, name, { includeInactive: true, limit: 3 });
    if (similar.length) {
      warnings.push(
        `Parecidos ya en el catálogo: ${similar.map((s) => s.name).join(", ")}. ¿Es realmente nuevo?`,
      );
    }

    const tier = ctx.business.tiers[0]?.code ?? "retail";
    return toWriteResult(ctx, {
      intent: "create_product",
      summary: `producto nuevo · ${name} a ${amount}/${unit}`,
      ops: [{ kind: "create", sku, name, category, unit, tier, amount }],
      unmatched: [],
      warnings,
    });
  },

  async cambiar_estado(input, ctx) {
    const product = await requireProduct(ctx, input.product_id);
    const active = Boolean(input.activo);
    if (product.active === active) {
      return {
        sin_cambios: true,
        nota: `${product.name} ya está ${active ? "activo" : "inactivo"}.`,
      };
    }
    return toWriteResult(ctx, {
      intent: "set_active",
      summary: `${product.name} pasa a ${active ? "activo" : "inactivo"}`,
      ops: [
        {
          kind: "active",
          productId: product.id,
          productName: product.name,
          from: product.active,
          to: active,
        },
      ],
      unmatched: [],
      warnings: [],
    });
  },

  async renombrar_producto(input, ctx) {
    const product = await requireProduct(ctx, input.product_id);
    const next = String(input.nuevo_nombre ?? "").trim();
    if (next.length < 2) throw new ToolError("el nombre nuevo es obligatorio");
    if (next === product.name) return { sin_cambios: true, nota: "el nombre es el mismo." };
    return toWriteResult(ctx, {
      intent: "rename_product",
      summary: `${product.name} → ${next}`,
      ops: [{ kind: "rename", productId: product.id, from: product.name, to: next }],
      unmatched: [],
      warnings: [],
    });
  },

  async importar_lista(input, ctx) {
    const raw = String(input.texto_crudo ?? "");
    if (raw.trim().length < 10) throw new ToolError("el texto de la lista está vacío");
    const diff = await parsePriceList(ctx.business, raw);
    if (diff.ops.length === 0) {
      return {
        sin_cambios: true,
        resumen: diff.summary,
        ya_al_dia: diff.unchanged ?? 0,
        sin_match: diff.unmatched,
        advertencias: diff.warnings,
      };
    }
    return toWriteResult(ctx, diff);
  },
};

export async function runTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ content: string; isError: boolean }> {
  const handler = HANDLERS[name];
  if (!handler) return { content: `tool desconocida: ${name}`, isError: true };
  try {
    return { content: JSON.stringify(await handler(input, ctx)), isError: false };
  } catch (err) {
    // Los errores de validación vuelven al modelo como resultado de tool para que
    // se corrija solo (pedir el tier, buscar el id de nuevo) en vez de cortar el turno.
    const message = err instanceof Error ? err.message : String(err);
    if (!(err instanceof ToolError)) console.error(`tool ${name}:`, err);
    return { content: JSON.stringify({ error: message }), isError: true };
  }
}
