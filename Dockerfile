FROM node:24-alpine
WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src
COPY public ./public
EXPOSE 3002
ENV PORT=3002
CMD ["node", "src/server.ts"]
