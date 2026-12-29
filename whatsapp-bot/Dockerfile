FROM node:20-alpine

WORKDIR /app

# Install production dependencies first for better Docker layer caching
COPY package.json package-lock.json* ./
COPY vendor ./vendor
RUN npm install --omit=dev

# Copy bot source
COPY src ./src

# Mount a persistent volume here so your WhatsApp QR login survives restarts
ENV NODE_ENV=production
ENV AUTH_DIR=/data/auth_info
RUN mkdir -p /data/auth_info

CMD ["npm", "start"]
