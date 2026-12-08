FROM node:20-alpine

ENV NODE_ENV=production \
    PORT=8080

WORKDIR /app

COPY package.json ./
COPY src/ ./src/
COPY register-commands.js ./

USER node

EXPOSE 8080

CMD ["node", "src/server.js"]
