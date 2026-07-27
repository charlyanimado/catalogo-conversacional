// Importación de una lista de precios pegada tal cual la manda el dueño.
//
// División de trabajo deliberada: el LLM hace SOLO lo difícil (leer texto libre y
// mapear nombres de la jerga a los SKUs reales del catálogo). Todo lo que es
// dinero — comparar contra el precio vigente, decidir qué cambió, detectar saltos
// sospechosos — es código determinístico acá abajo. Así una alucinación no puede
// inventar un cambio: si el SKU no existe en el catálogo traído de la base, la
// línea se descarta.

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { llm, llmAvailable, MODEL } from "./llm.ts";
import { listCatalog, type Business, type CatalogProduct } from "../domain/products.ts";
import {
  currentPrice,
  deltaWarning,
  tierLabel,
  validateAmount,
  type Diff,
  type DiffOp,
} from "../domain/pending.ts";

/** Normaliza para comparar nombres: "Corazón" y "Corazon" tienen que matchear. */
export const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();

/**
 * Pre-proceso determinístico. No hace falta para que el modelo entienda, hace
 * falta para que la salida sea estable entre corridas.
 */
export function sanitize(raw: string): string {
  return raw
    .replace(/\*+/g, " ")
    .replace(/[-–—_]{4,}/g, "\n")
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

// Validación de lo que devuelve el modelo. Tolerante a campos ausentes (los
// normaliza) pero estricta en los tipos: si un precio no es número, la línea no
// pasa. Es la primera de las tres barreras contra una alucinación; las otras dos
// son el cruce contra el catálogo real y la confirmación humana.
const ParsedList = z.object({
  listDate: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  prices: z
    .array(
      z.object({
        sku: z.string(),
        listName: z.string().default(""),
        tier: z.string().default("retail"),
        amount: z.number(),
        precioFijo: z.boolean().default(false),
      }),
    )
    .default([]),
  volumeDiscount: z
    .object({
      minQty: z
        .number()
        .nullish()
        .transform((v) => v ?? null),
      amount: z
        .number()
        .nullish()
        .transform((v) => v ?? null),
      enable: z.array(z.string()).default([]),
      disable: z.array(z.string()).default([]),
      ambiguous: z
        .array(z.object({ listName: z.string(), candidatos: z.array(z.string()).default([]) }))
        .default([]),
    })
    .nullish()
    .transform((v) => v ?? null),
  unmatched: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
});

type Parsed = z.output<typeof ParsedList>;

/**
 * El JSON estructurado se pide como una tool forzada en vez de con structured
 * outputs: el tool calling funciona igual en los dos endpoints de Bedrock y en la
 * API directa, así que cambiar de proveedor no toca esta parte.
 */
const PARSE_TOOL: Anthropic.Tool = {
  name: "cargar_lista",
  description: "Entrega la lista de precios ya interpretada y mapeada al catálogo.",
  input_schema: {
    type: "object",
    properties: {
      listDate: {
        type: ["string", "null"],
        description: "fecha de la lista si aparece, formato yyyy-mm-dd",
      },
      prices: {
        type: "array",
        items: {
          type: "object",
          properties: {
            sku: { type: "string", description: 'SKU exacto del catálogo, o "" si no matcheás' },
            listName: { type: "string", description: "cómo apareció el ítem en la lista" },
            tier: { type: "string", description: "code del nivel de precio del catálogo" },
            amount: { type: "number" },
            precioFijo: {
              type: "boolean",
              description: "true si la lista lo marca 'Precio fijo'",
            },
          },
          required: ["sku", "listName", "tier", "amount", "precioFijo"],
        },
      },
      volumeDiscount: {
        type: ["object", "null"],
        properties: {
          minQty: { type: ["number", "null"], description: "umbral, por ejemplo 10 (kg)" },
          amount: { type: ["number", "null"], description: "cuánto se descuenta, por ejemplo 1" },
          enable: {
            type: "array",
            items: { type: "string" },
            description: "SKUs que SÍ llevan descuento según la nota",
          },
          disable: {
            type: "array",
            items: { type: "string" },
            description: "SKUs que hoy lo tienen y la nota no cubre",
          },
          ambiguous: {
            type: "array",
            items: {
              type: "object",
              properties: {
                listName: { type: "string" },
                candidatos: { type: "array", items: { type: "string" } },
              },
              required: ["listName", "candidatos"],
            },
          },
        },
      },
      unmatched: {
        type: "array",
        items: { type: "string" },
        description: "ítems que no se pudieron mapear con confianza",
      },
      warnings: {
        type: "array",
        items: { type: "string" },
        description: "anomalías, typos y reglas del negocio que la lista no cumple",
      },
    },
    required: ["prices", "unmatched", "warnings"],
  },
};

function buildPrompt(business: Business, catalog: CatalogProduct[]): string {
  const tiers = business.tiers.map(
    (t) => `- ${t.code} — ${t.label}${t.aliases?.length ? ` (en la jerga: ${t.aliases.join(", ")})` : ""}`,
  );
  const items = catalog.map((p) => {
    const prices = p.prices.map((pr) => `${pr.tier}=${pr.amount}`).join(" ");
    return `- sku "${p.sku}" · "${p.name}" · ${p.unit} · ${prices || "sin precio"}${
      p.discount ? ` · hoy con descuento desde ${p.discount.minQty}` : ""
    }${p.active ? "" : " · INACTIVO"}`;
  });

  return `Sos un parser de listas de precios de ${business.name}. Recibís el texto crudo que el
dueño manda por WhatsApp y devolvés la estructura pedida. Moneda: ${business.currency}.

NIVELES DE PRECIO de este negocio (el campo tier debe ser uno de estos codes):
${tiers.join("\n")}

CATÁLOGO ACTUAL (el campo sku debe ser uno de estos, o "" si no matcheás con confianza):
${items.join("\n")}

REGLAS DEL NEGOCIO:
${business.rules.map((r) => `- ${r}`).join("\n")}

CÓMO TRABAJAR:
- Un ítem con varios niveles en la misma línea produce VARIAS entradas en prices, una por tier.
- Si el producto del negocio tiene un solo nivel, usá el tier de su precio vigente.
- Nunca inventes precios ni SKUs. Si dudás del mapeo, dejá sku="" y sumá el ítem a unmatched.
- Productos que no aparecen en la lista NO se tocan: no los incluyas.
- En volumeDiscount.enable/disable usá SKUs. Si la nota nombra algo ambiguo (ej. "alas" cuando
  hay tres productos con alas), NO elijas: va a ambiguous y a warnings.
- Si la lista viola una regla del negocio (ej. el nivel Esp no cumple la diferencia habitual),
  respetá lo que dice la lista y explicá la inconsistencia en warnings.`;
}

/**
 * Respaldo sin LLM (MOCK_LLM=1, o si falla la API en medio de la demo).
 * Matchea "<nombre> <precio>" línea por línea contra el catálogo, sin acentos.
 * No entiende la jerga ni las notas: es una red, no un reemplazo.
 */
function parseOffline(catalog: CatalogProduct[], raw: string): Parsed {
  const byName = new Map(catalog.map((p) => [fold(p.name), p]));
  const prices: Parsed["prices"] = [];
  const unmatched: string[] = [];

  for (const line of sanitize(raw).split("\n")) {
    const m = line.match(/^(.+?)\s+(\d+(?:[.,]\d{1,2})?)\s*(.*)$/);
    if (!m) continue;
    const [, rawName, rawAmount, tail] = m;
    const name = fold(rawName!);
    const product = byName.get(name);
    if (!product) {
      unmatched.push(rawName!.trim());
      continue;
    }
    prices.push({
      sku: product.sku,
      listName: rawName!.trim(),
      tier: product.prices[0]?.tier ?? "retail",
      amount: Number(rawAmount!.replace(",", ".")),
      precioFijo: /precio\s*fijo/i.test(tail ?? ""),
    });
  }

  return {
    listDate: null,
    prices,
    volumeDiscount: null,
    unmatched,
    warnings: ["Modo sin modelo: se leyeron solo las líneas simples y se ignoraron las notas."],
  };
}

async function parseWithModel(
  business: Business,
  catalog: CatalogProduct[],
  raw: string,
): Promise<Parsed> {
  const client = await llm();
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 8000,
    // Determinístico: dos corridas sobre la misma lista tienen que dar el mismo diff.
    temperature: 0,
    system: buildPrompt(business, catalog),
    messages: [{ role: "user", content: sanitize(raw) }],
    tools: [PARSE_TOOL],
    tool_choice: { type: "tool", name: PARSE_TOOL.name },
  });

  const block = res.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  if (!block) throw new Error("el parser no devolvió la estructura pedida");
  return ParsedList.parse(block.input);
}

/**
 * A qué nivel de precio corresponde la línea. Un producto solo puede cambiar de
 * precio en un nivel que YA usa: importar una lista actualiza precios, no crea
 * estructuras de precios nuevas.
 *
 * Devuelve null si la línea hay que descartarla.
 */
function resolveTier(
  product: CatalogProduct,
  requested: string,
  warnings: string[],
): string | null {
  const current = product.prices.map((p) => p.tier);

  if (current.includes(requested)) return requested;

  // Un solo nivel vigente: es ese, sin importar cómo lo haya llamado el modelo.
  if (current.length === 1) return current[0]!;

  // Producto sin precio todavía: se acepta lo que venga, no hay nada que romper.
  if (current.length === 0) return requested;

  // Varios niveles y ninguno coincide: no se adivina.
  warnings.push(
    `${product.name}: la lista trae el nivel "${requested}" y el producto usa ${current.join(", ")}. Lo dejé sin tocar.`,
  );
  return null;
}

/** Texto crudo → diff listo para confirmar. */
export async function parsePriceList(business: Business, raw: string): Promise<Diff> {
  const catalog = await listCatalog(business, { includeInactive: true });

  let parsed: Parsed;
  if (!llmAvailable()) {
    parsed = parseOffline(catalog, raw);
  } else {
    try {
      parsed = await parseWithModel(business, catalog, raw);
    } catch (err) {
      console.error("parser LLM falló, uso el respaldo offline:", err);
      parsed = parseOffline(catalog, raw);
      parsed.warnings.unshift("El modelo no respondió: lectura básica de respaldo. Revisá bien.");
    }
  }

  const bySku = new Map(catalog.map((p) => [p.sku, p]));
  const ops: DiffOp[] = [];
  const warnings = [...parsed.warnings];
  const unmatched = [...parsed.unmatched];
  const seen = new Set<string>();
  let unchanged = 0;

  for (const row of parsed.prices) {
    const product = bySku.get(row.sku);
    if (!product) {
      // El modelo devolvió un SKU que no existe: se descarta, no se crea nada.
      unmatched.push(row.listName || row.sku || "(sin nombre)");
      continue;
    }

    // Barrera dura: el nivel de precio NO lo decide el modelo. Si eligiera uno que
    // el producto no usa, en vez de actualizar el precio crearía otro en paralelo y
    // el producto quedaría con dos vigentes. Esto no puede vivir en el prompt.
    const tier = resolveTier(product, row.tier, warnings);
    if (tier === null) continue;

    const key = `${product.id}:${tier}`;
    if (seen.has(key)) {
      warnings.push(`"${row.listName}" aparece dos veces para ${product.name}: uso el primero.`);
      continue;
    }
    seen.add(key);

    let amount: number;
    try {
      amount = validateAmount(row.amount, `el precio de ${product.name}`);
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    const from = await currentPrice(product.id, tier);
    if (from === amount) {
      // El precio de la lista es el que ya está: no es un cambio, pero tampoco es
      // un ítem que "no vino". Se cuenta aparte y se informa.
      unchanged++;
      continue;
    }

    ops.push({
      kind: "price",
      productId: product.id,
      productName: product.name,
      tier,
      tierLabel: tierLabel(business, tier),
      from,
      to: amount,
    });

    const warn = deltaWarning(product.name, from, amount);
    if (warn) warnings.push(warn);

    // "Precio fijo" significa que no lleva descuento por volumen: si hoy lo tiene,
    // hay que apagarlo. Es un cambio que la lista implica sin nombrarlo.
    if (row.precioFijo && product.discount) {
      ops.push({
        kind: "discount",
        productId: product.id,
        productName: product.name,
        enabled: false,
        minQty: product.discount.minQty,
        amount: product.discount.amount,
      });
      warnings.push(`${product.name} viene marcado "precio fijo": se apaga el descuento.`);
    }
  }

  const vd = parsed.volumeDiscount;
  if (vd) {
    const minQty = vd.minQty ?? 10;
    const amount = vd.amount ?? 1;
    for (const sku of vd.enable) {
      const product = bySku.get(sku);
      if (!product || product.discount) continue;
      ops.push({
        kind: "discount",
        productId: product.id,
        productName: product.name,
        enabled: true,
        minQty,
        amount,
      });
    }
    for (const sku of vd.disable) {
      const product = bySku.get(sku);
      if (!product || !product.discount) continue;
      ops.push({
        kind: "discount",
        productId: product.id,
        productName: product.name,
        enabled: false,
        minQty: product.discount.minQty,
        amount: product.discount.amount,
      });
    }
    for (const amb of vd.ambiguous) {
      warnings.push(
        `"${amb.listName}" en la nota de descuento: ${amb.candidatos.join(", ")}. Elegí vos.`,
      );
    }
  }

  const precios = ops.filter((o) => o.kind === "price").length;
  const descuentos = ops.length - precios;
  const partes = [
    precios ? `${precios} precio${precios === 1 ? "" : "s"}` : null,
    descuentos ? `${descuentos} descuento${descuentos === 1 ? "" : "s"}` : null,
  ].filter(Boolean);

  const alDia = unchanged ? ` · ${unchanged} ya estaban al día` : "";

  return {
    intent: "import_list",
    summary: partes.length
      ? `${partes.join(" y ")} cambian${alDia}${parsed.listDate ? ` · lista del ${parsed.listDate}` : ""}`
      : `la lista no cambia ningún precio${alDia}`,
    ops,
    unchanged,
    unmatched,
    warnings,
  };
}
