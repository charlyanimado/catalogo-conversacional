// Aplica migraciones y (opcionalmente) el seed.
//   pnpm db:setup   -> migra y siembra si la DB está vacía
//   pnpm db:reset   -> migra y vuelve a sembrar, borrando lo que haya
//
// Va por el cliente de Postgres en vez de docker-entrypoint-initdb.d para que
// funcione igual contra Postgres local, Neon o Aurora.

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pool, q, DATABASE_URL } from "./client.ts";

const MIGRATIONS_DIR = new URL("../../db/migrations/", import.meta.url).pathname;
const SEED_FILE = new URL("../../db/seed.sql", import.meta.url).pathname;

async function waitForDb(attempts = 30) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await q("select 1");
      return;
    } catch (err) {
      if (i === attempts) throw err;
      process.stdout.write(i === 1 ? "esperando la DB" : ".");
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function main() {
  const reset = process.argv.includes("--reset");
  console.log(`DB: ${DATABASE_URL.replace(/:\/\/[^@]+@/, "://***@")}`);

  await waitForDb();

  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    await pool.query(await readFile(join(MIGRATIONS_DIR, f), "utf8"));
    console.log(`✓ migración ${f}`);
  }

  const [{ n }] = await q<{ n: number }>("select count(*)::int as n from businesses");
  if (n > 0 && !reset) {
    console.log(`· seed omitido (${n} negocio(s) ya cargado(s)). Usá db:reset para rehacerlo.`);
  } else {
    await pool.query(await readFile(SEED_FILE, "utf8"));
    const [c] = await q<{ productos: number; precios: number }>(
      `select (select count(*)::int from products) as productos,
              (select count(*)::int from prices where valid_to is null) as precios`,
    );
    console.log(`✓ seed: ${c.productos} productos, ${c.precios} precios vigentes`);
  }

  await pool.end();
}

main().catch(async (err) => {
  console.error("✗", err instanceof Error ? err.message : err);
  await pool.end().catch(() => {});
  process.exit(1);
});
