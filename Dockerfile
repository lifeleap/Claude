FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 CARDS_DIR=/data/cards
# 沒有外部相依套件，直接複製即可
COPY package.json ./
COPY server ./server
COPY public ./public
COPY data/rent.json ./data/rent.json
RUN mkdir -p /data/cards && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
