---
inclusion: manual
---

# Runbook de deploy

Todo en `us-east-1`. El repo es público: acá van los nombres, no los identificadores
de la cuenta. `$ACCOUNT` sale de `aws sts get-caller-identity --query Account --output text`.

| Pieza | Identificador |
|---|---|
| Imagen | `$ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/catalogo-conversacional:latest` |
| Servicio | ECS Express Mode `catalogo-conversacional`, cluster `default` |
| Base | Aurora Serverless v2 `catalogo-db`, 0.5–4 ACU, sin acceso público |
| Secretos | `catalogo/database-url`, `catalogo/telegram` |
| Roles | `catalogoTaskExecutionRole`, `catalogoExpressInfrastructureRole`, `catalogoTaskRole` |
| Logs | grupo `/aws/ecs/default/catalogo-conversacional-*` |

## Publicar una versión nueva

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REPO=$ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/catalogo-conversacional:latest

aws ecr get-login-password --region us-east-1 \
  | podman login --username AWS --password-stdin ${ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com
podman build --platform linux/amd64 -t $REPO .
podman push $REPO
```

Después, un `update-express-gateway-service` con el mismo `primaryContainer` fuerza el
reemplazo de la task: no hay `--force-new-deployment` en la API de Express.

`--platform linux/amd64` no es opcional: Fargate corre en x86 y una imagen de otra
arquitectura falla al arrancar con un error que no explica nada.

## Decisiones y trampas

- **App Runner no se usa**: está discontinuado desde el 30/04/2026 y no acepta cuentas
  nuevas. El reemplazo es ECS Express Mode.
- **`maxTaskCount` tiene que ser 1** mientras el bot corra en la nube: Telegram admite
  un solo consumidor por token con long-polling, y dos réplicas se pelean los mensajes.
- **`HOST=0.0.0.0`** en el contenedor. Con el default de loopback no entra tráfico.
- **`RUN_MIGRATIONS=1`** hace que `src/main.ts` migre antes de levantar la API, en un
  proceso aparte porque `setup.ts` cierra su pool al terminar.
- La `DATABASE_URL` lleva `?sslmode=require`: Aurora exige TLS y el cliente solo activa
  SSL si ve ese parámetro.
- El grupo de seguridad de la base solo acepta 5432 desde el CIDR de la VPC. No abrirlo
  a internet.
- `cpu` y `memory` en la API de Express van como strings de unidades Fargate
  (`"1024"`, `"2048"`), no como vCPU ni GB.

## Diagnóstico

Los logs del contenedor están en CloudWatch. Si el health check falla, mirar en este
orden: la app no escucha en 3000, no llega a la base (grupo de seguridad o secreto), o
el rol de la task no puede invocar Bedrock.
