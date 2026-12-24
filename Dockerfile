FROM node:22-alpine

WORKDIR /app

COPY package.json server.mjs ./
COPY lib ./lib
COPY public ./public

RUN mkdir -p /data && chown -R node:node /app /data

USER node

ENV NODE_ENV=production \
    PORT=3847 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3847)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
