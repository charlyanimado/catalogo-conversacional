// Autorización del bot.
//
// Sin fila en `authorized_users`, el bot ignora el mensaje EN SILENCIO. No responde
// "no autorizado": eso le confirmaría a un desconocido que el bot existe y que
// alguien lo maneja. Un backoffice conversacional es escritura a la base desde un
// canal público; la allowlist es lo que lo hace defendible.

import { one } from "../db/client.ts";
import { getBusiness, type Business } from "../domain/products.ts";

export type Authorized = { business: Business; label: string; role: "editor" | "viewer" };

export async function authorize(telegramUserId: number): Promise<Authorized | undefined> {
  const row = await one<{ slug: string; label: string; role: "editor" | "viewer" }>(
    `select b.slug, u.label, u.role
       from authorized_users u
       join businesses b on b.id = u.business_id
      where u.telegram_user_id = $1`,
    [telegramUserId],
  );
  if (!row) return undefined;
  const business = await getBusiness(row.slug);
  if (!business) return undefined;
  return { business, label: row.label, role: row.role };
}

/**
 * Alta de los administradores declarados en TELEGRAM_ADMIN_IDS (coma-separados),
 * contra el negocio de DEFAULT_BUSINESS. Es comodidad de arranque: evita entrar a
 * psql para insertar tu propio user_id. La allowlist sigue siendo la tabla; esto
 * solo la siembra desde una variable de entorno.
 */
export async function ensureAdmins(): Promise<number> {
  const raw = process.env.TELEGRAM_ADMIN_IDS?.trim();
  if (!raw) return 0;

  const slug = process.env.DEFAULT_BUSINESS ?? "polleria-central";
  const business = await getBusiness(slug);
  if (!business) {
    console.warn(`· TELEGRAM_ADMIN_IDS ignorado: no existe el negocio "${slug}"`);
    return 0;
  }

  const ids = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);

  for (const id of ids) {
    await one(
      `insert into authorized_users (telegram_user_id, business_id, label, role)
       values ($1, $2, $3, 'editor')
       on conflict (telegram_user_id) do update
         set business_id = excluded.business_id, role = 'editor'`,
      [id, business.id, `admin ${id}`],
    );
  }
  return ids.length;
}
