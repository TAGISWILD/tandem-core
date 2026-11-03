# Build context: repository root.
FROM nginx:1.27-alpine
RUN rm /etc/nginx/conf.d/default.conf
COPY infra/nginx/templates/ /etc/nginx/templates/
COPY infra/nginx/snippets/ /etc/nginx/snippets/
EXPOSE 8080
