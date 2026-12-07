# Build context: repository root.
FROM nginx:1.27-alpine
RUN rm /etc/nginx/conf.d/default.conf
COPY infra/nginx/templates/ /etc/nginx/templates/
COPY infra/nginx/snippets/ /etc/nginx/snippets/
# Template defaults; deployments override them.
ENV TANDEM_TRUST_CF_HEADER=0
EXPOSE 8080
