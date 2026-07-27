import { readFileSync } from "node:fs";
import pg from "pg";

const { Pool } = pg;

// numeric/decimal llega como string desde pg para no perder precisión.
// Acá los precios son chicos (< 1e6) así que Number es seguro y simplifica todo.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number(v));
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:dev@localhost:5432/catalogo";

const wantsTls = /\bsslmode=(require|verify-ca|verify-full|prefer)\b/.test(DATABASE_URL);

/**
 * El `sslmode` se saca de la cadena y el TLS se decide acá.
 *
 * Motivo: las versiones nuevas de `pg` interpretan `sslmode=require` como
 * `verify-full`, y esa configuración de la URL le gana a la opción `ssl` del
 * constructor. En un contenedor sin el bundle de CAs de Amazon eso falla con
 * "unable to get local issuer certificate" y la app no arranca.
 */
const connectionString = DATABASE_URL.replace(/([?&])sslmode=[^&]*&?/, "$1").replace(/[?&]$/, "");

/**
 * Con `DATABASE_CA_PATH` apuntando al bundle de CAs de RDS se valida el certificado
 * del servidor (lo correcto en producción). Sin él, la conexión sigue cifrada pero no
 * se verifica la identidad del servidor: aceptable dentro de la VPC, donde el grupo
 * de seguridad ya restringe quién puede hablarle a la base.
 */
function tlsConfig() {
  if (!wantsTls) return undefined;
  const caPath = process.env.DATABASE_CA_PATH;
  if (caPath) return { ca: readFileSync(caPath, "utf8") };
  return { rejectUnauthorized: false };
}

export const pool = new Pool({
  connectionString,
  max: 5,
  ssl: tlsConfig(),
});

/** Query parametrizada. Nunca interpolar valores en el SQL. */
export async function q<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const res = await pool.query<T>(sql, params);
  return res.rows;
}

export async function one<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  return (await q<T>(sql, params))[0];
}

/** Corre fn dentro de una transacción; rollback ante cualquier error. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}
