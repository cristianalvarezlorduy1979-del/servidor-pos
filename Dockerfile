# Imagen ligera oficial de Node.js Alpine
FROM node:20-alpine

# Directorio de trabajo
WORKDIR /app

# Instalar dependencias primero
COPY package*.json ./
RUN npm install --omit=dev

# Copiar el código fuente completo
COPY . .

# Exponer puerto para Coolify / Traefik
EXPOSE 3000 3001

# Variables de entorno
ENV NODE_ENV=production
ENV PORT=3000

# Iniciar servidor Express
CMD ["node", "server.js"]
