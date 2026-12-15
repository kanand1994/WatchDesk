# Official Playwright image with all browser dependencies & Chromium pre-installed
FROM mcr.microsoft.com/playwright:v1.50.0-noble

WORKDIR /app

ENV NODE_ENV=production
ENV TZ=Asia/Kolkata
ENV DEBIAN_FRONTEND=noninteractive

# Set timezone to Asia/Kolkata and install Linux desktop audio utilities
RUN apt-get update && apt-get install -y --no-install-recommends \
    tzdata \
    pulseaudio-utils \
    espeak-ng \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci && npx playwright install chromium

COPY . .

# Expose Web Control Center port
EXPOSE 3000

CMD ["npm", "run", "start:server"]
