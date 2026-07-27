// POC del parser de listas de precios del WhatsApp -> estructura para update-prices.
//
// Corre:
//   pnpm add @anthropic-ai/sdk         # zod ya esta en deps
//   export ANTHROPIC_API_KEY=sk-ant-...   (o `ant auth login`)
//   npx tsx scripts/parse-list.poc.ts < lista.txt
//
// Idea: el LLM hace SOLO el trabajo dificil (parsear texto libre + mapear nombres
// a los productos EXACTOS de DynamoDB + flaguear ambiguedades). La logica de dinero
// (+1/+2, escribir en Dynamo, dry-run) queda en update-prices.ts, deterministica.

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

// --- Catalogo actual (en produccion se trae de DynamoDB, category=POLLO) ---
// El parser mapea los nombres de la lista contra ESTOS nombres exactos.
type CatalogItem = { name: string; kind: "simple" | "variants"; hasVolumeDiscount: boolean };

const CATALOG: CatalogItem[] = [
  { name: "Pollo", kind: "variants", hasVolumeDiscount: false },              // "Menor"
  { name: "Pollo caja cerrada", kind: "variants", hasVolumeDiscount: false }, // "Mayor y Caja"
  { name: "Menudo", kind: "simple", hasVolumeDiscount: false },
  { name: "Filete", kind: "simple", hasVolumeDiscount: true },
  { name: "Molida", kind: "simple", hasVolumeDiscount: true },
  { name: "Pechuga", kind: "simple", hasVolumeDiscount: true },
  { name: "Pierna entrepierna", kind: "simple", hasVolumeDiscount: false },
  { name: "Pierna", kind: "simple", hasVolumeDiscount: true },
  { name: "Muslo de pierna", kind: "simple", hasVolumeDiscount: false },
  { name: "Ala 1ra", kind: "simple", hasVolumeDiscount: true },
  { name: "Muslo de alas", kind: "simple", hasVolumeDiscount: true },
  { name: "Pistolitas", kind: "simple", hasVolumeDiscount: false },
  { name: "Patas", kind: "simple", hasVolumeDiscount: false },
  { name: "Molleja", kind: "simple", hasVolumeDiscount: false },
  { name: "Hígado con corazon", kind: "simple", hasVolumeDiscount: false },
  { name: "Higado", kind: "simple", hasVolumeDiscount: false },
  { name: "Hueso", kind: "simple", hasVolumeDiscount: false },
  { name: "Corazon", kind: "simple", hasVolumeDiscount: false },
  { name: "Cuello", kind: "simple", hasVolumeDiscount: false },
  { name: "Rabadilla", kind: "simple", hasVolumeDiscount: true },
  { name: "Cuero", kind: "simple", hasVolumeDiscount: false },
  { name: "Quilla", kind: "simple", hasVolumeDiscount: false },
  { name: "Descarte", kind: "simple", hasVolumeDiscount: false },
  { name: "Ala 2da", kind: "simple", hasVolumeDiscount: false },
  { name: "Ala 2da sin escoger", kind: "simple", hasVolumeDiscount: false },
  { name: "Pollo oferta", kind: "simple", hasVolumeDiscount: false },
];

// --- Schema de salida (lo que el parser DEBE devolver) ---
const ParsedList = z.object({
  polloBaseKg: z.number().nullable().describe("precio c/m de 'Menor' (Pollo po01), o null si no viene"),
  cajaBaseKg: z.number().nullable().describe("precio c/m de 'Mayor/Caja' (po15), o null si no viene"),
  menudoFlat: z.number().nullable().describe("precio parejo de Menudo, o null si no viene"),
  priceMap: z.array(
    z.object({
      dbName: z.string().describe("nombre EXACTO del catalogo; '' si no matchea ninguno"),
      listName: z.string().describe("como aparecio en la lista"),
      price: z.number(),
      precioFijo: z.boolean().describe("true si la lista lo marca 'Precio Fijo'"),
    }),
  ),
  // Solo productos que la nota de mayor cubre Y no estan marcados precio fijo, o al reves.
  volumeDiscount: z.array(z.object({ dbName: z.string(), enabled: z.boolean() })),
  unmatched: z.array(z.string()).describe("items de la lista que NO se pudieron mapear con confianza"),
  notes: z.array(z.string()).describe("anomalias/typos/ambiguedades para revision humana"),
});

const SYSTEM = `Sos un parser de listas de precios de una polleria en Cochabamba, Bolivia.
Recibis el texto crudo que el jefe manda por WhatsApp y devolves la estructura pedida.

CATALOGO (mapea SOLO a estos nombres exactos; el campo dbName debe ser uno de estos o ""):
${CATALOG.map((c) => `- "${c.name}" (${c.kind}${c.hasVolumeDiscount ? ", hoy con descuento" : ""})`).join("\n")}

REGLAS:
- "Menor" (o "X Menor") -> polloBaseKg (el precio c/m). "Mayor y Caja" / "Mayor X caja" -> cajaBaseKg (c/m).
  Devolve SOLO el valor c/m; el sistema deriva s/m (+1) y Especial (+2). Si en la lista el s/m o Esp
  NO cumplen +1/+2, NO ajustes el base: agregá una nota describiendo la inconsistencia.
- "Menudo" es precio unico parejo -> menudoFlat.
- Mapeos de nombre conocidos: "Alas 1ra"->"Ala 1ra", "Ala 2da escogida"->"Ala 2da",
  "Pistolas"->"Pistolitas", "Patas"->"Patas", "Molida"->"Molida", "Muslo de alas"->"Muslo de alas".
  Usá similitud razonable para el resto, pero si dudás, dejá dbName="" y agregá el item a unmatched.
- "Precio Fijo" / "precio fijo" junto a un producto -> precioFijo=true (no lleva descuento por mayor).
- Nota de abajo tipo "Trozado x mayor ... menos 1 Bs solo: Pierna, Filete, ...": son los que LLEVAN
  descuento por mayor. Para cada producto de esa nota, comparalo con su tag: si NO dice precio fijo,
  volumeDiscount enabled=true; si SI dice precio fijo, enabled=false (el tag manda). Incluí en
  volumeDiscount SOLO los productos donde enabled difiere de su estado actual en el catalogo.
- Productos que NO aparezcan en la lista: NO los incluyas (no se tocan).
- Nunca inventes precios. Ante cualquier ambiguedad real, usá unmatched/notes en vez de adivinar.`;

async function main() {
  const raw = await new Promise<string>((resolve) => {
    let buf = "";
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => resolve(buf));
  });

  const client = new Anthropic();
  const res = await client.messages.parse({
    model: "claude-opus-5",
    max_tokens: 8000,
    thinking: { type: "adaptive" },
    system: SYSTEM,
    messages: [{ role: "user", content: raw }],
    output_config: { format: zodOutputFormat(ParsedList) },
  });

  console.log(JSON.stringify(res.parsed_output, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
