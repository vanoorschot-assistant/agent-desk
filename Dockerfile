# No npm install: the service uses only Node's own modules.
FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

# The usage numbers live in /data (a named volume in compose). Made here and
# owned by the unprivileged `node` user, so a new volume gets the same owner.
RUN mkdir /data && chown node:node /data
VOLUME /data

USER node
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
EXPOSE 8080
CMD ["node", "src/server.js"]
