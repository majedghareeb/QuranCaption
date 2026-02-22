FROM node:20-alpine

WORKDIR /app

RUN apk add --no-cache ffmpeg yt-dlp fontconfig font-noto font-noto-arabic

COPY package*.json ./
RUN npm install

COPY server.mjs ./server.mjs

EXPOSE 3000

CMD ["node", "server.mjs"]
