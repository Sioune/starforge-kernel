# 星火内核 · 页面镜像（只做界面，执行在本机）
#
# 这个镜像不运行内核：它只提供构建好的前端，并把 /api、/ref 反向代理到
# 你电脑上的内核（通过隧道或公网地址）。生成、渲染、字幕、即梦提交仍在本机执行。
FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
# 前端构建只依赖 devDependencies；安装时跳过安装脚本，避免触发内核 postinstall。
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build:web

FROM nginx:1.27-alpine
# 官方镜像会在启动时用 envsubst 渲染 /etc/nginx/templates/*.template
ENV KERNEL_UPSTREAM_URL=http://127.0.0.1:8788 \
    KERNEL_UPSTREAM_TOKEN=""
COPY deploy/web/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /src/dist/web /usr/share/nginx/html
EXPOSE 8080
