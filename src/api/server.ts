// API del catálogo + estático del front.
// Solo LECTURA: las escrituras pasan por el bot, con confirmación humana.
// Si alguna vez se agregan mutaciones acá, necesitan autenticación.

import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { one, pool } from "../db/client.ts";
import { getBusiness, listBusinesses, listCatalog, priceHistory, searchProducts } from "../domain/products.ts";
import { applyPending, cancelPending, getPending } from "../domain/pending.ts";
import { runAgent } from "../agent/run.ts";
import { describeProvider } from "../agent/llm.ts";
import { renderDiff, renderNotes } from "../agent/render.ts";
import {
  cleanupExpired,
  createSandbox,
  DEMO_ENABLED,
  isDemoSlug,
  rateLimitByIp,
  resolveSession,
  useSession,
} from "../demo/session.ts";

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "127.0.0.1";
const DEFAULT_BUSINESS = process.env.DEFAULT_BUSINESS ?? "polleria-central";

const app = Fastify({ logger: { transport: undefined, level: "warn" } });

await app.register(fastifyStatic, {
  root: new URL("../../web", import.meta.url).pathname,
});

async function resolveBusiness(slug?: string) {
  const biz = await getBusiness(slug ?? DEFAULT_BUSINESS);
  if (!biz) throw Object.assign(new Error(`negocio "${slug}" no existe`), { statusCode: 404 });
  return biz;
}

app.get("/api/health", async () => {
  await pool.query("select 1");
  return { ok: true };
});

app.get("/api/businesses", async () => ({ businesses: await listBusinesses() }));

app.get<{
  Querystring: { business?: string; q?: string; inactivos?: string };
}>("/api/products", async (req) => {
  const biz = await resolveBusiness(req.query.business);
  const includeInactive = req.query.inactivos === "1";
  const products = req.query.q
    ? await searchProducts(biz, req.query.q, { includeInactive, limit: 20 })
    : await listCatalog(biz, { includeInactive });

  return {
    business: { slug: biz.slug, name: biz.name, currency: biz.currency, tiers: biz.tiers },
    count: products.length,
    products,
    servedAt: new Date().toISOString(),
  };
});

app.get<{ Params: { id: string }; Querystring: { tier?: string } }>(
  "/api/products/:id/history",
  async (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw Object.assign(new Error("id inválido"), { statusCode: 400 });
    return { history: await priceHistory(id, { tier: req.query.tier }) };
  },
);

// ---------------------------------------------------------------------------
// Chat de demo
// ---------------------------------------------------------------------------
// El catálogo real se administra por Telegram, con allowlist. Para que cualquiera
// pueda probar el producto sin estar en esa allowlist, cada visitante recibe una
// COPIA desechable del catálogo y el chat web solo puede escribir ahí:
// `useSession` deriva el negocio del token, nunca del body. El negocio real sigue
// siendo de lectura por HTTP.

const sessionHeader = (req: { headers: Record<string, unknown> }) => {
  const raw = req.headers["x-demo-session"];
  return typeof raw === "string" ? raw : undefined;
};

function requireDemo() {
  if (!DEMO_ENABLED) {
    throw Object.assign(new Error("el chat de demo está apagado"), { statusCode: 503 });
  }
}

/**
 * ¿El cambio pendiente pertenece a alguna copia de demo?
 *
 * La sesión del visitante puede rotar entre que se propone un cambio y que se
 * confirma (dos pestañas comparten localStorage, o la copia venció y el front pidió
 * otra). Atar la confirmación a la sesión exacta hacía fallar el flujo con
 * "ese cambio no existe en tu sesión".
 *
 * La barrera que importa es otra y sigue intacta: solo se puede aplicar sobre negocios
 * `demo-*`, nunca sobre el catálogo real. Lo peor que puede pasar es que alguien
 * confirme un cambio propuesto en otra copia desechable.
 */
async function pendingIsDemo(businessId: number): Promise<boolean> {
  const row = await one<{ slug: string }>(`select slug from businesses where id = $1`, [businessId]);
  return Boolean(row && isDemoSlug(row.slug));
}

app.post("/api/demo/session", async (req) => {
  requireDemo();
  if (!rateLimitByIp(req.ip)) {
    throw Object.assign(new Error("demasiadas sesiones desde tu conexión, esperá un rato"), {
      statusCode: 429,
    });
  }
  const { token, business } = await createSandbox();
  return {
    session: token,
    business: { slug: business.slug, name: business.name, currency: business.currency },
  };
});

app.post<{ Body: { message?: string } }>("/api/chat", async (req, reply) => {
  requireDemo();
  const message = String(req.body?.message ?? "").trim();
  if (!message) throw Object.assign(new Error("mensaje vacío"), { statusCode: 400 });
  if (message.length > 6000) {
    throw Object.assign(new Error("mensaje demasiado largo"), { statusCode: 413 });
  }

  const session = await useSession(sessionHeader(req));
  if (!session.ok) return reply.code(session.status).send({ error: session.error });

  const result = await runAgent({
    business: session.business,
    actor: `web:${session.business.slug}`,
    source: "web",
    conversationKey: session.business.slug,
    message,
    demo: true,
  });

  return {
    text: result.text,
    remaining: session.remaining,
    proposals: result.proposals.map((p) => ({
      id: p.id,
      summary: p.diff.summary,
      diff: renderDiff(p.diff, { all: true }).text,
      notes: renderNotes(p.diff),
      count: p.diff.ops.length,
    })),
  };
});

/** Confirmar es un acto humano: este endpoint es el botón, no el agente. */
app.post<{ Params: { id: string } }>("/api/changes/:id/apply", async (req, reply) => {
  requireDemo();
  const session = await resolveSession(sessionHeader(req));
  if (!session.ok) return reply.code(session.status).send({ error: session.error });

  const pending = await getPending(req.params.id);
  if (!pending || !(await pendingIsDemo(pending.businessId))) {
    return reply.code(404).send({ error: "ese cambio ya no existe" });
  }

  const result = await applyPending(req.params.id, "demo web");
  if (!result.ok) return reply.code(409).send({ error: result.reason });
  return { applied: result.applied, diff: renderDiff(result.diff, { all: true }).text };
});

app.post<{ Params: { id: string } }>("/api/changes/:id/cancel", async (req, reply) => {
  requireDemo();
  const session = await resolveSession(sessionHeader(req));
  if (!session.ok) return reply.code(session.status).send({ error: session.error });

  const pending = await getPending(req.params.id);
  if (!pending || !(await pendingIsDemo(pending.businessId))) {
    return reply.code(404).send({ error: "ese cambio ya no existe" });
  }
  return { cancelled: await cancelPending(req.params.id) };
});

app.setErrorHandler((err, _req, reply) => {
  const code = (err as { statusCode?: number }).statusCode ?? 500;
  if (code >= 500) app.log.error(err);
  reply.code(code).send({ error: err.message });
});

// Barrido de los sandboxes vencidos: el cascade de business_id limpia productos,
// precios, pendientes y auditoría de la copia.
if (DEMO_ENABLED) {
  await cleanupExpired().catch((err) => app.log.warn(err));
  setInterval(() => void cleanupExpired().catch(() => {}), 10 * 60 * 1000);
}

await app.listen({ port: PORT, host: HOST });
console.log(`API  http://${HOST}:${PORT}/api/products`);
console.log(`Web  http://${HOST}:${PORT}/`);
console.log(`Demo ${DEMO_ENABLED ? "chat web habilitado" : "chat web apagado (DEMO_CHAT=0)"}`);
console.log(`LLM  ${describeProvider()}`);
