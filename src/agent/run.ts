// Loop de conversación con tool calling. Sirve a los dos transportes (Telegram y
// chat web): la diferencia entre canales es quién dibuja los botones, no el agente.

import type Anthropic from "@anthropic-ai/sdk";
import type { Business } from "../domain/products.ts";
import { getPending, type Diff } from "../domain/pending.ts";
import { buildSystemPrompt } from "./system-prompt.ts";
import { runTool, TOOLS, type ToolContext } from "./tools.ts";
import { llm, llmAvailable, MODEL } from "./llm.ts";

/** Tope de vueltas del loop: sin esto, un modelo confundido puede girar sin fin. */
const MAX_TURNS = 8;
/** Cuántos mensajes de historial se mandan de vuelta. Suficiente para "y el otro?". */
const HISTORY_LIMIT = 16;

export type AgentReply = {
  text: string;
  /** Cambios propuestos en este turno, para que el transporte muestre los botones. */
  proposals: { id: string; diff: Diff }[];
};

export type Conversation = { messages: Anthropic.MessageParam[]; touchedAt: number };

const conversations = new Map<string, Conversation>();

export function conversationFor(key: string): Conversation {
  let convo = conversations.get(key);
  if (!convo) {
    convo = { messages: [], touchedAt: Date.now() };
    conversations.set(key, convo);
  }
  convo.touchedAt = Date.now();
  return convo;
}

export function resetConversation(key: string) {
  conversations.delete(key);
}

/** Corta conversaciones viejas para que el proceso no crezca sin límite. */
export function pruneConversations(maxAgeMs = 2 * 60 * 60 * 1000) {
  const cutoff = Date.now() - maxAgeMs;
  for (const [key, convo] of conversations) if (convo.touchedAt < cutoff) conversations.delete(key);
}

function textOf(message: Anthropic.Message): string {
  return message.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Un turno completo: manda el mensaje del usuario, ejecuta las tools que pida el
 * modelo y devuelve el texto final más los cambios que quedaron pendientes.
 */
export async function runAgent(args: {
  business: Business;
  actor: string;
  source: ToolContext["source"];
  conversationKey: string;
  message: string;
  demo?: boolean;
}): Promise<AgentReply> {
  const convo = conversationFor(args.conversationKey);
  const ctx: ToolContext = {
    business: args.business,
    actor: args.actor,
    source: args.source,
    pendings: [],
  };

  convo.messages.push({ role: "user", content: args.message });

  // Sin modelo no hay agente, pero importar_lista tiene respaldo offline: si el
  // texto parece una lista, se procesa igual. Es la red para la demo sin internet.
  if (!llmAvailable()) return offlineReply(ctx, args.message, convo);

  const client = await llm();
  const system = buildSystemPrompt(args.business, { demo: args.demo });

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 2000,
      system,
      tools: TOOLS,
      messages: convo.messages,
    });

    convo.messages.push({ role: "assistant", content: response.content });

    const calls = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
    );

    if (calls.length === 0) {
      trim(convo);
      return { text: textOf(response) || "Listo.", proposals: await collect(ctx) };
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      const out = await runTool(call.name, (call.input ?? {}) as Record<string, unknown>, ctx);
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        content: out.content,
        is_error: out.isError,
      });
    }
    convo.messages.push({ role: "user", content: results });
  }

  trim(convo);
  return {
    text: "Me quedé dando vueltas con eso. ¿Lo intentamos de otra forma?",
    proposals: await collect(ctx),
  };
}

/** Recorta el historial dejando los últimos mensajes, sin partir pares tool_use/result. */
function trim(convo: Conversation) {
  if (convo.messages.length <= HISTORY_LIMIT) return;
  let start = convo.messages.length - HISTORY_LIMIT;
  while (start < convo.messages.length) {
    const message = convo.messages[start]!;
    const isToolResult =
      Array.isArray(message.content) && message.content.some((b) => b.type === "tool_result");
    if (message.role === "user" && !isToolResult) break;
    start++;
  }
  convo.messages = convo.messages.slice(start);
}

async function collect(ctx: ToolContext): Promise<{ id: string; diff: Diff }[]> {
  const out: { id: string; diff: Diff }[] = [];
  for (const id of ctx.pendings) {
    const pending = await getPending(id);
    if (pending) out.push({ id, diff: pending.diff });
  }
  return out;
}

/**
 * Respaldo sin modelo. No conversa: si el mensaje parece una lista de precios la
 * importa, y si no, explica que el modelo no está disponible. Mantiene vivo el
 * flujo de confirmación, que es lo que hay que poder mostrar.
 */
async function offlineReply(
  ctx: ToolContext,
  message: string,
  convo: Conversation,
): Promise<AgentReply> {
  const looksLikeList = message.split("\n").filter((l) => /\d/.test(l)).length >= 3;
  convo.messages.push({
    role: "assistant",
    content: looksLikeList ? "Leí la lista." : "Modo sin modelo.",
  });

  if (looksLikeList) {
    const out = await runTool("importar_lista", { texto_crudo: message }, ctx);
    const proposals = await collect(ctx);
    if (proposals.length) return { text: "Leí la lista sin el modelo, revisala bien.", proposals };
    const parsed = JSON.parse(out.content) as { resumen?: string; error?: string };
    return { text: parsed.resumen ?? parsed.error ?? "No encontré cambios en la lista.", proposals: [] };
  }

  return {
    text:
      "Estoy sin modelo (MOCK_LLM o falta la API key), así que no puedo interpretar texto libre. " +
      "Podés pegarme la lista de precios completa y la leo igual, o mirar el catálogo en la web.",
    proposals: [],
  };
}
