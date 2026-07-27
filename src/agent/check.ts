// Verificación mínima del modelo: una llamada de pocos tokens para saber si el
// proveedor está bien configurado antes de depurar el bot entero.
//
//   pnpm llm:check

import { describeProvider, llm, llmAvailable, MODEL, PROVIDER } from "./llm.ts";

console.log(`proveedor: ${describeProvider()}`);

if (PROVIDER === "bedrock") {
  const { existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { AWS_SHARED_DIR } = await import("./llm.ts");
  console.log(
    "credenciales:" +
      ` env=${process.env.AWS_ACCESS_KEY_ID ? "sí" : "no"}` +
      ` perfil=${process.env.AWS_PROFILE ?? "(default)"}` +
      ` ~/.aws/credentials=${existsSync(join(AWS_SHARED_DIR, "credentials")) ? "sí" : "no"}` +
      ` ~/.aws/config=${existsSync(join(AWS_SHARED_DIR, "config")) ? "sí" : "no"}` +
      ` bearer=${process.env.AWS_BEARER_TOKEN_BEDROCK ? "sí" : "no"}`,
  );
}

if (!llmAvailable()) {
  console.error(
    PROVIDER === "bedrock"
      ? "\nNo veo credenciales de AWS. Probá `aws sts get-caller-identity`; si falla, corré `aws configure`."
      : "\nFalta ANTHROPIC_API_KEY en .env.",
  );
  process.exit(1);
}

try {
  const client = await llm();
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 16,
    messages: [{ role: "user", content: "Respondé solo: ok" }],
  });
  const text = res.content.find((b) => b.type === "text");
  console.log(`respuesta: ${text && text.type === "text" ? text.text.trim() : "(vacía)"}`);
  console.log(`tokens: ${res.usage.input_tokens} in / ${res.usage.output_tokens} out`);
  console.log("\n✓ el modelo responde");
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`\n✗ falló la llamada: ${message}`);
  if (PROVIDER === "bedrock") {
    if (/401|authentication_error|authorization/i.test(message)) {
      console.error(
        "\nEs un problema de credenciales, no del modelo: el request salió sin firmar.\n" +
          "  · si usás SSO, corré `aws sso login` y exportá AWS_PROFILE con el nombre del perfil\n" +
          "  · o poné AWS_PROFILE=<tu-perfil> en .env\n" +
          "  · o pegá las credenciales directo en .env: AWS_ACCESS_KEY_ID y AWS_SECRET_ACCESS_KEY",
      );
    } else {
      console.error(
        "\nLo típico en Bedrock:\n" +
          `  · falta el acuerdo del modelo en la cuenta (agreementAvailability NOT_AVAILABLE) para "${MODEL}"\n` +
          "  · el modelo no existe en esa región → probá otra en AWS_REGION\n" +
          "  · el id de modelo no corresponde al endpoint → ajustá AGENT_MODEL\n" +
          "  · faltan permisos IAM para invocar Bedrock",
      );
    }
  }
  process.exit(1);
}
