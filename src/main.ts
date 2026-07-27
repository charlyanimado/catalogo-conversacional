// Entrypoint único para el deploy: API + front + bot en un proceso.
//
// En desarrollo conviene separarlos (`pnpm dev` y `pnpm bot` en dos terminales) para
// que el --watch no reinicie el polling de Telegram a cada guardado. En producción,
// un solo proceso: menos piezas, menos costo, y el long-polling necesita estar vivo
// igual que la API.

import { spawnSync } from "node:child_process";

// Migrar al arrancar deja el deploy autocontenido: no hace falta entrar a la base
// a mano la primera vez. Corre en un proceso aparte porque setup.ts cierra su pool
// al terminar, y el de la API tiene que quedar vivo.
// Las migraciones son idempotentes, así que reintentar un deploy no rompe nada.
if (process.env.RUN_MIGRATIONS === "1") {
  const setup = spawnSync(process.execPath, ["src/db/setup.ts"], { stdio: "inherit" });
  if (setup.status !== 0) {
    console.error("✗ las migraciones fallaron, no arranco");
    process.exit(1);
  }
}

await import("./api/server.ts");

if (process.env.TELEGRAM_BOT_TOKEN) {
  await import("./bot/index.ts");
} else {
  console.log("· sin TELEGRAM_BOT_TOKEN: corre solo la web y el chat de demo.");
}
