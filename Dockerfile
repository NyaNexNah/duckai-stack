FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
COPY croxy/package.json croxy/
COPY duck-main/package.json duck-main/
RUN npm install --omit=dev

COPY . .

RUN python3 -m pip install --no-cache-dir --break-system-packages -r captcha/requirements.txt

ENV NODE_ENV=production
EXPOSE 8899

CMD ["bash", "start.sh"]
