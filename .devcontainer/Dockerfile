FROM mcr.microsoft.com/devcontainers/base:alpine

RUN apk add --no-cache nodejs npm neovim tree-sitter-markdown \
 && npm install -g pnpm yarn \
 && npm cache clean --force
