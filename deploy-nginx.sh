#!/bin/bash
# Деплой analytics-demo на VPS: nginx-блок + расширение сертификата.
# Запуск:  bash deploy-nginx.sh  (предполагается ssh-доступ к хосту с правами sudo)
set -u

SLUG=analytics-demo
SUB=${SLUG}.palmira-lab.online
IP=186.246.3.229

echo "=== 1. Статика на сервер ==="
# /var/www принадлежит root: каталог стенда создаёт sudo, дальше rsync работает от deploy
ssh myrvps "sudo mkdir -p /var/www/$SLUG && sudo chown deploy:deploy /var/www/$SLUG" || { echo "mkdir failed"; exit 1; }
rsync -a --delete ~/Projects/dev/analytics-demo/dist/ myrvps:/var/www/$SLUG/ || { echo "rsync failed"; exit 1; }

echo "=== 2. nginx-блок (только :80 на время HTTP-01 проверки) ==="
ssh myrvps "sudo tee /etc/nginx/sites-available/$SLUG >/dev/null" <<'NGINX'
# Стенд analytics-demo: статика Vue (SQLite-WASM демо управленческой аналитики)
server {
    listen 80;
    listen [::]:80;
    server_name analytics-demo.palmira-lab.online;

    location / {
        # certbot HTTP-01 добавит сюда свой проверочный location;
        # редирект на HTTPS включим после выпуска сертификата
        try_files $uri $uri/ =404;
    }
}
NGINX
[ $? -ne 0 ] && { echo "nginx conf write failed"; exit 1; }

ssh myrvps "sudo ln -sf /etc/nginx/sites-available/$SLUG /etc/nginx/sites-enabled/$SLUG && sudo nginx -t" || { echo "nginx -t failed"; exit 1; }
ssh myrvps "sudo systemctl reload nginx" || exit 1

echo "=== 3. certbot expand (HTTP-01) ==="
# ВАЖНО: перечислить ВСЕ существующие имена сертификата, иначе они выпадут
ssh myrvps "sudo certbot certonly --nginx --non-interactive --cert-name palmira-lab.ru --expand \
  -d demo-cabinet.palmira-lab.online -d demo-messenger.palmira-lab.online -d keitaro.palmira-lab.online \
  -d palmira-lab.online -d palmira-lab.ru -d palmiralab.online -d palmiralab.ru \
  -d parts-search.palmira-lab.online -d profile-api.palmira-lab.online -d www.palmira-lab.online \
  -d www.palmira-lab.ru -d www.palmiralab.online -d www.palmiralab.ru \
  -d analytics-demo.palmira-lab.online" || { echo "certbot failed"; exit 1; }

echo "=== 4. Полный блок: редирект на HTTPS + 443 ==="
ssh myrvps "sudo tee /etc/nginx/sites-available/$SLUG >/dev/null" <<'NGINX'
# Стенд analytics-demo: статика Vue (SQLite-WASM демо управленческой аналитики)
server {
    listen 80;
    listen [::]:80;
    server_name analytics-demo.palmira-lab.online;
    location / { return 301 https://$host$request_uri; }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name analytics-demo.palmira-lab.online;

    ssl_certificate /etc/letsencrypt/live/palmira-lab.ru/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/palmira-lab.ru/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    root /var/www/analytics-demo;
    index index.html;

    # хешированные ассеты — кэш на год
    location /assets/ {
        add_header Cache-Control "public, max-age=31536000, immutable";
        try_files $uri =404;
    }
    # .wasm отдавать с правильным типом (иначе некоторые браузеры отказываются компилировать)
    location ~ \.wasm$ {
        types { application/wasm wasm; }
        add_header Cache-Control "public, max-age=31536000, immutable";
        try_files $uri =404;
    }
    location / {
        add_header Cache-Control "no-cache";
        try_files $uri $uri/ =404;
    }
}
NGINX
[ $? -ne 0 ] && { echo "full conf write failed"; exit 1; }
ssh myrvps "sudo nginx -t && sudo systemctl reload nginx" || { echo "final nginx failed"; exit 1; }

echo "=== 5. Проверки ==="
sleep 2
echo -n "https status: "; curl -s -o /dev/null -w '%{http_code}\n' --max-time 15 https://$SUB/
echo -n "wasm status:  "; curl -s -o /dev/null -w '%{http_code}\n' --max-time 15 https://$SUB/assets/sql-wasm-Bu87Kycj.wasm
echo -n "demo-messenger: "; curl -s -o /dev/null -w '%{http_code}\n' --max-time 15 https://demo-messenger.palmira-lab.online/
echo -n "parts-search: "; curl -s -o /dev/null -w '%{http_code}\n' --max-time 15 https://parts-search.palmira-lab.online/
echo -n "profile-api: "; curl -s -o /dev/null -w '%{http_code}\n' --max-time 15 https://profile-api.palmira-lab.online/
echo "=== ГОТОВО ==="
