# Imagen del deploy: API + front + bot en un proceso.
#
# Sin build step: Node 22 ejecuta TypeScript borrando tipos, así que la imagen
# lleva el fuente tal cual. Menos etapas, menos cosas que fallan, y lo que corre
# en producción es exactamente lo que se lee en el repo.

FROM node:22-alpine

# Versión fija de pnpm, la misma que en desarrollo. Con corepack habría que declarar
# `packageManager` en package.json y depender de su resolución: una variable más.
RUN npm install -g pnpm@11.11.0

WORKDIR /app

# Las dependencias se copian primero para que la capa se cachee mientras el
# código cambia.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY db ./db

# Sin esto App Runner no le llega tráfico: por defecto la API escucha en loopback.
ENV HOST=0.0.0.0
ENV PORT=3000
ENV NODE_ENV=production

EXPOSE 3000

# Usuario sin privilegios: la imagen de node ya trae `node`.
USER node

# App Runner y ECS usan el health check del servicio; este es para docker local.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT??3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/main.ts"]
