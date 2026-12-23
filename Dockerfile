FROM node:22-alpine
RUN apk add --no-cache git
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY package.json ./
COPY server.js ./
COPY public ./public
RUN mkdir -p /app/data
EXPOSE 3000
# 数据目录：挂平台侧的 Volume 到 /app/data（或用 DATA_DIR 指到平台要求的位置）
# 注意：不要在这里写 VOLUME 指令，Railway 等平台会判定 Dockerfile 非法
CMD ["node", "server.js"]
