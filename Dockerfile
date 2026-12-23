FROM node:22-alpine
RUN apk add --no-cache git
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000
COPY package.json ./
COPY server.js ./
COPY public ./public
RUN mkdir -p /app/data
EXPOSE 3000
# 数据目录：把持久盘挂到这里（或用 DATA_DIR 指到平台要求的位置）
VOLUME ["/app/data"]
CMD ["node", "server.js"]
