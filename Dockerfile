FROM nginx:alpine

# Copia i file statici della Web App (esclude file di sviluppo tramite .dockerignore)
COPY index.html manifest.json styles.css /usr/share/nginx/html/
COPY js /usr/share/nginx/html/js

# Configurazione Nginx leggera con cache corretta per JS/CSS e header PWA
RUN printf 'server {\n\
    listen 80;\n\
    server_name _;\n\
    root /usr/share/nginx/html;\n\
    index index.html;\n\
    location / {\n\
        try_files $uri $uri/ /index.html;\n\
    }\n\
    location ~* \\.(js|css)$ {\n\
        add_header Cache-Control "no-cache";\n\
    }\n\
}\n' > /etc/nginx/conf.d/default.conf

EXPOSE 80
