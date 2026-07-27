// Un solo lugar donde se decide de dónde sale el modelo.
//
// Dos proveedores, misma Messages API:
//   - anthropic: api.anthropic.com, se paga con créditos de la API.
//   - bedrock:   el modelo corre dentro de tu cuenta de AWS y se paga con el
//                billing de AWS (créditos incluidos). Mismo request, mismas tools,
//                mismos structured outputs.
//
// El resto del código no sabe cuál está activo: pide un cliente y listo. Cambiar
// de proveedor es una variable de entorno, no un refactor.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";

/** Ruta del archivo de credenciales compartido, para diagnóstico. */
export const AWS_SHARED_DIR = join(process.env.HOME ?? homedir(), ".aws");

export type Provider = "anthropic" | "bedrock";

/** Si no se declara, se infiere: con API key va directo, sin key intenta Bedrock. */
export const PROVIDER: Provider =
  (process.env.LLM_PROVIDER as Provider | undefined) ??
  (process.env.ANTHROPIC_API_KEY ? "anthropic" : "bedrock");

/**
 * Endpoint de Bedrock:
 *   runtime -> bedrock-runtime, el clásico. Los modelos se invocan por perfil de
 *              inferencia (`us.` adelante). Es el que funciona en cuentas sin
 *              habilitación especial.
 *   mantle  -> bedrock-mantle, la Messages API nueva. Requiere que la cuenta tenga
 *              acceso a los modelos de la generación 5.
 */
export const BEDROCK_ENDPOINT = (process.env.BEDROCK_ENDPOINT ?? "runtime") as "runtime" | "mantle";

const DEFAULT_MODEL: Record<Provider, string> = {
  // El prefijo `us.` es el perfil de inferencia regional, no un adorno: estos
  // modelos no admiten invocación directa, solo por perfil.
  bedrock: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  anthropic: "claude-sonnet-4-5",
};

export const MODEL = process.env.AGENT_MODEL ?? DEFAULT_MODEL[PROVIDER];

/** Apaga el modelo sin apagar el producto: la base y la confirmación siguen reales. */
export const MOCK_LLM = process.env.MOCK_LLM === "1";

export const AWS_REGION = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1";

/** ¿Hay con qué llamar al modelo? Se chequea antes de intentar, para poder degradar. */
export function llmAvailable(): boolean {
  if (MOCK_LLM) return false;
  if (PROVIDER === "anthropic") return Boolean(process.env.ANTHROPIC_API_KEY);
  // Bedrock usa la cadena de credenciales de AWS y no se puede validar sin llamar.
  // Alcanza con que haya alguna fuente posible: variables de entorno, rol de la
  // task (App Runner/ECS), o el archivo compartido — que es el caso del perfil
  // `default`, el único que no deja rastro en el entorno.
  if (
    process.env.AWS_ACCESS_KEY_ID ||
    process.env.AWS_PROFILE ||
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
    process.env.AWS_ROLE_ARN
  ) {
    return true;
  }

  const aws = join(process.env.HOME ?? homedir(), ".aws");
  return existsSync(join(aws, "credentials")) || existsSync(join(aws, "config"));
}

let cached: Anthropic | undefined;

/**
 * Cliente perezoso: se crea en el primer uso, no al importar el módulo. Si se
 * creara al importar, arrancar la API sin credenciales tiraría el proceso entero
 * en vez de degradar al modo sin modelo.
 */
export async function llm(): Promise<Anthropic> {
  if (cached) return cached;

  if (PROVIDER === "anthropic") {
    cached = new Anthropic();
    return cached;
  }

  const { AnthropicBedrock, AnthropicBedrockMantle } = await import("@anthropic-ai/bedrock-sdk");

  if (BEDROCK_ENDPOINT === "mantle") {
    // Este cliente sí acepta perfil nombrado. Con el perfil `default` en
    // ~/.aws/credentials y nada en el entorno, la cadena por defecto no lo levanta
    // y el request saldría sin firmar (401 "Missing authorization").
    const options: { awsRegion: string; awsProfile?: string } = { awsRegion: AWS_REGION };
    if (useSharedProfile()) options.awsProfile = process.env.AWS_PROFILE ?? "default";
    return (cached = new AnthropicBedrockMantle(options) as unknown as Anthropic);
  }

  // El cliente clásico no toma perfil por opción: usa la cadena de credenciales de
  // AWS, que lee AWS_PROFILE del entorno. Por eso esa variable va en el .env.
  return (cached = new AnthropicBedrock({ awsRegion: AWS_REGION }) as unknown as Anthropic);
}

/**
 * ¿Hay que nombrar un perfil? Solo cuando las credenciales vienen del archivo
 * compartido. En App Runner o ECS las da el rol de la task y forzar un perfil
 * inexistente rompería el deploy.
 */
function useSharedProfile(): boolean {
  if (process.env.AWS_PROFILE) return true;
  const fromEnvironment =
    process.env.AWS_ACCESS_KEY_ID ||
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
    process.env.AWS_ROLE_ARN ||
    process.env.AWS_BEARER_TOKEN_BEDROCK;
  // Sin credenciales en el entorno estamos en una máquina de desarrollo: el perfil
  // puede estar en ~/.aws/credentials o declarado en ~/.aws/config (caso SSO).
  return !fromEnvironment;
}

export function describeProvider(): string {
  if (MOCK_LLM) return "modo sin modelo (MOCK_LLM=1)";
  if (!llmAvailable()) {
    return PROVIDER === "anthropic"
      ? "sin ANTHROPIC_API_KEY: modo sin modelo"
      : "sin credenciales de AWS: modo sin modelo";
  }
  return PROVIDER === "bedrock"
    ? `Bedrock (${BEDROCK_ENDPOINT}) · ${MODEL} · ${AWS_REGION}`
    : `Anthropic API · ${MODEL}`;
}
