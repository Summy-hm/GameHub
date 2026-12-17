FROM node:22-alpine
RUN apk add --no-cache git
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY server.js ./
COPY public ./public
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["node", "server.js"]
