// Bot de Telegram (long-polling).
//
// Por qué polling y no webhook: el webhook exige URL pública y HTTPS, o un túnel en
// desarrollo — un punto más de falla justo en la demo. `getUpdates` funciona detrás
// de cualquier NAT. El webhook es el camino de producción y es un cambio de diez
// líneas, no de arquitectura.

import TelegramBot from "node-telegram-bot-api";
import { pool } from "../db/client.ts";
import { applyPending, cancelPending, getPending, listOpenPending } from "../domain/pending.ts";
import { pruneConversations, resetConversation, runAgent } from "../agent/run.ts";
import { countLabel, renderApplied, renderDiff, renderForTelegram } from "../agent/render.ts";
import { authorize, ensureAdmins, type Authorized } from "./auth.ts";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEB_URL = process.env.PUBLIC_WEB_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;

if (!TOKEN) {
  console.error(
    "Falta TELEGRAM_BOT_TOKEN en .env. Pedile un token a @BotFather y volvé a correr `pnpm bot`.",
  );
  process.exit(1);
}

const bot = new TelegramBot(TOKEN, { polling: true });
const HTML = { parse_mode: "HTML" as const };

const AYUDA = `Escribime normal, sin formato. Por ejemplo:

• ¿cuánto está el pollo?
• subí la pechuga a 32
• agregá Chorizo parrillero a 45
• saca las patas del catálogo
• historial de la pechuga
• …o pegá la lista entera del día

Todo cambio te lo muestro antes de guardarlo.

/catalogo — ver la web
/pendientes — cambios sin confirmar
/reset — olvidar la conversación`;

function confirmKeyboard(id: string, truncated: number) {
  const row = [{ text: "✅ Aplicar", callback_data: `ap:${id}` }];
  if (truncated > 0) row.push({ text: "👀 Ver todo", callback_data: `sh:${id}` });
  row.push({ text: "❌ Cancelar", callback_data: `ca:${id}` });
  return { reply_markup: { inline_keyboard: [row] } };
}

// ---------------------------------------------------------------------------
// Mensajes
// ---------------------------------------------------------------------------

bot.on("message", async (msg) => {
  const text = msg.text?.trim();
  const userId = msg.from?.id;
  if (!text || !userId) return;

  const auth = await authorize(userId);
  if (!auth) return; // silencio deliberado

  try {
    if (text === "/start" || text === "/ayuda" || text === "/help") {
      await bot.sendMessage(msg.chat.id, AYUDA);
      return;
    }
    if (text === "/catalogo") {
      await bot.sendMessage(msg.chat.id, `Catálogo de ${auth.business.name}: ${WEB_URL}`);
      return;
    }
    if (text === "/reset") {
      resetConversation(String(msg.chat.id));
      await bot.sendMessage(msg.chat.id, "Listo, arrancamos de nuevo.");
      return;
    }
    if (text === "/pendientes") {
      await sendPendingList(msg.chat.id, auth);
      return;
    }

    await handleTurn(msg.chat.id, userId, auth, text);
  } catch (err) {
    console.error("mensaje:", err);
    // Regla: nunca quedarse en silencio ante un autorizado. Si algo falla, se dice.
    await bot
      .sendMessage(msg.chat.id, "Se me cayó algo procesando eso. Probá de nuevo en un momento.")
      .catch(() => {});
  }
});

async function handleTurn(chatId: number, userId: number, auth: Authorized, text: string) {
  // Placeholder que después se edita en el mismo lugar: sin esto hay varios
  // segundos de silencio mientras piensa el modelo y parece que se colgó.
  await bot.sendChatAction(chatId, "typing").catch(() => {});
  const placeholder = await bot.sendMessage(chatId, "⏳ Un segundo…");

  const reply = await runAgent({
    business: auth.business,
    actor: `tg:${userId}`,
    source: "telegram",
    conversationKey: String(chatId),
    message: text,
  });

  const [first, ...rest] = reply.proposals;

  if (!first) {
    await bot.editMessageText(reply.text || "Listo.", {
      chat_id: chatId,
      message_id: placeholder.message_id,
    });
    return;
  }

  if (auth.role !== "editor") {
    await bot.editMessageText(
      "Tenés permiso de lectura: puedo mostrarte precios, pero no cambiarlos.",
      { chat_id: chatId, message_id: placeholder.message_id },
    );
    await cancelPending(first.id);
    for (const p of rest) await cancelPending(p.id);
    return;
  }

  const { truncated } = renderDiff(first.diff);
  await bot.editMessageText(renderForTelegram(first.diff), {
    chat_id: chatId,
    message_id: placeholder.message_id,
    ...HTML,
    ...confirmKeyboard(first.id, truncated),
  });

  for (const proposal of rest) {
    const extra = renderDiff(proposal.diff);
    await bot.sendMessage(chatId, renderForTelegram(proposal.diff), {
      ...HTML,
      ...confirmKeyboard(proposal.id, extra.truncated),
    });
  }
}

async function sendPendingList(chatId: number, auth: Authorized) {
  const open = await listOpenPending(auth.business.id);
  if (!open.length) {
    await bot.sendMessage(chatId, "No hay cambios esperando confirmación.");
    return;
  }
  for (const pending of open) {
    const { truncated } = renderDiff(pending.diff);
    await bot.sendMessage(chatId, renderForTelegram(pending.diff), {
      ...HTML,
      ...confirmKeyboard(pending.id, truncated),
    });
  }
}

// ---------------------------------------------------------------------------
// Botones
// ---------------------------------------------------------------------------

bot.on("callback_query", async (query) => {
  const data = query.data ?? "";
  const userId = query.from.id;
  const message = query.message;
  if (!message) return;

  const auth = await authorize(userId);
  if (!auth) {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  const [action, id] = data.split(":");
  if (!id) {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  const pending = await getPending(id);
  // Un pending de otro negocio no se toca, aunque el id sea válido.
  if (!pending || pending.businessId !== auth.business.id) {
    await bot.answerCallbackQuery(query.id, { text: "Ese cambio ya no existe." });
    return;
  }

  const target = { chat_id: message.chat.id, message_id: message.message_id };

  try {
    if (action === "sh") {
      const { text } = renderDiff(pending.diff, { all: true });
      await bot.sendMessage(
        message.chat.id,
        `<b>${countLabel(pending.diff)}</b>\n<pre>${text
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")}</pre>`,
        HTML,
      );
      await bot.answerCallbackQuery(query.id);
      return;
    }

    if (action === "ca") {
      await cancelPending(id);
      await bot.editMessageText("❌ Cancelado. No se cambió nada.", target);
      await bot.answerCallbackQuery(query.id);
      return;
    }

    if (action !== "ap") {
      await bot.answerCallbackQuery(query.id);
      return;
    }

    if (auth.role !== "editor") {
      await bot.answerCallbackQuery(query.id, { text: "Solo lectura." });
      return;
    }

    const result = await applyPending(id, auth.label);
    if (!result.ok) {
      const reason = {
        expired: "⌛ Este cambio venció (más de 15 min). Los precios pudieron cambiar, mandámelo de nuevo.",
        already_applied: "Ya estaba aplicado.",
        cancelled: "Este cambio estaba cancelado.",
        not_found: "Ese cambio ya no existe.",
      }[result.reason];
      await bot.editMessageText(reason, target).catch(() => {});
      await bot.answerCallbackQuery(query.id, { text: "Sin cambios" });
      return;
    }

    // Se edita el mensaje original y los botones desaparecen: no se puede doble-aplicar
    // desde la UI, y la transacción ya lo garantiza del lado de la base.
    await bot.editMessageText(renderApplied(result.diff, auth.label), { ...target, ...HTML });
    await bot.answerCallbackQuery(query.id, { text: `Aplicado: ${result.applied}` });
  } catch (err) {
    console.error("callback:", err);
    await bot.answerCallbackQuery(query.id, { text: "Falló, probá de nuevo." }).catch(() => {});
  }
});

bot.on("polling_error", (err) => console.error("polling:", err.message));

setInterval(() => pruneConversations(), 30 * 60 * 1000);

const admins = await ensureAdmins();

// `getMe` es solo para el log de arranque: si Telegram no contesta (red del evento,
// arranque del contenedor antes de tener salida a internet), no tiene por qué tirar
// el proceso. El polling reintenta solo.
try {
  const me = await bot.getMe();
  console.log(
    `Bot @${me.username} escuchando` +
      (admins ? ` · ${admins} admin(s) de TELEGRAM_ADMIN_IDS` : " · allowlist: tabla authorized_users"),
  );
} catch (err) {
  console.error("no pude confirmar la identidad del bot, sigo escuchando:", err);
}

// Un error de red hablando con Telegram no justifica matar el proceso: la API HTTP
// y el chat web viven en el mismo contenedor y tienen que seguir sirviendo.
process.on("unhandledRejection", (err) => console.error("promesa sin manejar:", err));

async function shutdown() {
  await bot.stopPolling().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
