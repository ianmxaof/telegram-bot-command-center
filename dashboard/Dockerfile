# TBCC dashboard: static Vite build served by nginx, proxying /api to the api service.
# Build context is the repository root (see docker-compose.yml).

FROM node:22-alpine AS build
WORKDIR /src
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci
COPY dashboard/ ./
RUN npm run build

FROM nginx:1.27-alpine
# The official image renders /etc/nginx/templates/*.template into /etc/nginx/conf.d/ at start.
COPY dashboard/docker/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /src/dist /usr/share/nginx/html
ENV TBCC_API_UPSTREAM_HOST=api
ENV TBCC_API_UPSTREAM_PORT=8000
ENV TBCC_INTERNAL_API_KEY=
EXPOSE 80
