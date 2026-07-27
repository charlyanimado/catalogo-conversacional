// Sandbox de la demo pública.
//
// El problema: la allowlist de Telegram es lo que hace seguro escribir a la base
// desde un canal público, pero deja al jurado afuera. Sacarla para la demo sería
// regalar justo la parte defendible.
//
// La solución: cada visitante recibe SU PROPIA COPIA del catálogo — un negocio
// efímero con slug `demo-*` — y el chat web solo puede escribir ahí. El negocio
// real queda de lectura por HTTP, sin excepciones. El aislamiento no es una capa
// nueva: `products`, `prices`, `pending_changes` y `audit_log` ya cuelgan de
// business_id, así que el `on delete cascade` limpia todo cuando la copia expira.

import { randomBytes } from "node:crypto";
import { one, q, tx } from "../db/client.ts";
import { getBusiness, type Business } from "../domain/products.ts";

const SOURCE_SLUG = process.env.DEFAULT_BUSINESS ?? "polleria-central";
const PREFIX = "demo-";

export const DEMO_ENABLED = process.env.DEMO_CHAT !== "0";

/** Cuánto vive una copia antes de que la barra la limpie. */
const TTL_MINUTES = Number(process.env.DEMO_TTL_MINUTES ?? 120);
/** Techo de mensajes por sesión: la API key está detrás de un endpoint público. */
const MAX_MESSAGES = Number(process.env.DEMO_MAX_MESSAGES ?? 25);
/** Techo de sandboxes vivos, para que nadie llene la base creando sesiones. */
const MAX_SANDBOXES = Number(process.env.DEMO_MAX_SANDBOXES ?? 150);
/** Sesiones nuevas por IP y por hora. */
const MAX_SESSIONS_PER_IP = Number(process.env.DEMO_MAX_SESSIONS_PER_IP ?? 6);

type Usage = { messages: number; startedAt: number };
const usage = new Map<string, Usage>();
const perIp = new Map<string, number[]>();

export function isDemoSlug(slug: string): boolean {
  return slug.startsWith(PREFIX);
}

export function sessionSlug(token: string): string {
  return PREFIX + token;
}

/** Token opaco y corto. No hay nada secreto en un sandbox, pero tampoco es adivinable. */
function newToken(): string {
  return randomBytes(9).toString("base64url");
}

export function rateLimitByIp(ip: string): boolean {
  const now = Date.now();
  const hits = (perIp.get(ip) ?? []).filter((t) => now - t < 60 * 60 * 1000);
  if (hits.length >= MAX_SESSIONS_PER_IP) {
    perIp.set(ip, hits);
    return false;
  }
  hits.push(now);
  perIp.set(ip, hits);
  return true;
}

export async function cleanupExpired(): Promise<number> {
  const rows = await q<{ slug: string }>(
    `delete from businesses
      where slug like $1 and created_at < now() - ($2 || ' minutes')::interval
      returning slug`,
    [PREFIX + "%", String(TTL_MINUTES)],
  );
  for (const row of rows) usage.delete(row.slug.slice(PREFIX.length));
  return rows.length;
}

/**
 * Clona el catálogo del negocio real en un negocio nuevo. Todo en una transacción:
 * un sandbox a medio crear sería peor que ninguno.
 */
export async function createSandbox(): Promise<{ token: string; business: Business }> {
  await cleanupExpired();

  const [{ n }] = await q<{ n: number }>(
    `select count(*)::int as n from businesses where slug like $1`,
    [PREFIX + "%"],
  );
  if (n >= MAX_SANDBOXES) {
    throw Object.assign(new Error("La demo está saturada, probá en unos minutos."), {
      statusCode: 503,
    });
  }

  const token = newToken();
  const slug = sessionSlug(token);

  await tx(async (c) => {
    const created = await c.query<{ id: number }>(
      // El nombre lleva el sufijo a propósito: si la copia se llama igual que el
      // original, en pantalla parece el mismo catálogo con precios contradictorios.
      `insert into businesses (slug, name, currency, locale, tiers, rules)
       select $2, name || ' · copia de prueba', currency, locale, tiers, rules
         from businesses where slug = $1
       returning id`,
      [SOURCE_SLUG, slug],
    );
    const target = created.rows[0]?.id;
    if (!target) throw new Error(`no existe el negocio base "${SOURCE_SLUG}"`);

    const source = await c.query<{ id: number }>(`select id from businesses where slug = $1`, [
      SOURCE_SLUG,
    ]);
    const sourceId = source.rows[0]!.id;

    await c.query(
      `insert into products (business_id, sku, name, category, unit, active, sort_order)
       select $2, sku, name, category, unit, active, sort_order
         from products where business_id = $1`,
      [sourceId, target],
    );

    // Se copia el historial completo, no solo los precios vigentes: así "mostrame el
    // historial" tiene algo que mostrar en la demo.
    await c.query(
      `insert into prices (product_id, tier, amount, valid_from, valid_to, actor)
       select np.id, pr.tier, pr.amount, pr.valid_from, pr.valid_to, pr.actor
         from products op
         join prices pr on pr.product_id = op.id
         join products np on np.business_id = $2 and np.sku = op.sku
        where op.business_id = $1`,
      [sourceId, target],
    );

    await c.query(
      `insert into volume_discounts (product_id, min_qty, discount_amount)
       select np.id, vd.min_qty, vd.discount_amount
         from products op
         join volume_discounts vd on vd.product_id = op.id
         join products np on np.business_id = $2 and np.sku = op.sku
        where op.business_id = $1`,
      [sourceId, target],
    );
  });

  const business = await getBusiness(slug);
  if (!business) throw new Error("el sandbox no quedó creado");

  usage.set(token, { messages: 0, startedAt: Date.now() });
  return { token, business };
}

export type SessionCheck =
  | { ok: true; business: Business; remaining: number }
  | { ok: false; status: number; error: string };

/**
 * Resuelve la sesión del header y descuenta un mensaje del cupo.
 * El business NUNCA llega desde el cliente: se deriva del token. Sin esto,
 * cambiar un id en el request permitiría escribir en el catálogo real.
 */
export async function useSession(token: string | undefined): Promise<SessionCheck> {
  if (!token || !/^[A-Za-z0-9_-]{8,32}$/.test(token)) {
    return { ok: false, status: 401, error: "sesión inválida, recargá la página" };
  }

  const business = await getBusiness(sessionSlug(token));
  if (!business || !isDemoSlug(business.slug)) {
    return { ok: false, status: 410, error: "la sesión de demo venció, recargá la página" };
  }

  const current = usage.get(token) ?? { messages: 0, startedAt: Date.now() };
  if (current.messages >= MAX_MESSAGES) {
    return {
      ok: false,
      status: 429,
      error: `Llegaste al límite de ${MAX_MESSAGES} mensajes de la demo. Recargá para empezar otra.`,
    };
  }
  current.messages++;
  usage.set(token, current);

  return { ok: true, business, remaining: MAX_MESSAGES - current.messages };
}

/** Igual que useSession pero sin consumir cupo (para aplicar o cancelar un cambio). */
export async function resolveSession(token: string | undefined): Promise<SessionCheck> {
  if (!token || !/^[A-Za-z0-9_-]{8,32}$/.test(token)) {
    return { ok: false, status: 401, error: "sesión inválida, recargá la página" };
  }
  const business = await getBusiness(sessionSlug(token));
  if (!business || !isDemoSlug(business.slug)) {
    return { ok: false, status: 410, error: "la sesión de demo venció, recargá la página" };
  }
  return { ok: true, business, remaining: MAX_MESSAGES - (usage.get(token)?.messages ?? 0) };
}
