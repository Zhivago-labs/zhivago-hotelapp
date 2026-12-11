#!/bin/sh
# Alerta de disco da VPS (instalado em /usr/local/bin/zhivago-disk-alert.sh, roda de hora em hora
# pelo cron do root). Acima de 70% manda "atenção"; acima de 85%, "urgente". No máximo um e-mail por
# dia para cada nível. O e-mail sai pela mesma conta SMTP do Zhivago (variáveis SMTP_* do container
# da API), sem serviço extra.
#
# Teste manual (manda um e-mail mesmo com o disco tranquilo):
#   FORCE_TEST=1 /usr/local/bin/zhivago-disk-alert.sh
set -eu

TO="${ALERT_TO:-fabio.fernandes@grupoprominas.com.br}"
STATE=/var/lib/zhivago-disk-alert
mkdir -p "$STATE"

USE=$(df --output=pcent / | tail -1 | tr -dc '0-9')
LEVEL=""
if [ "$USE" -ge 85 ]; then LEVEL=urgente
elif [ "$USE" -ge 70 ]; then LEVEL=atencao
fi
[ -n "${FORCE_TEST:-}" ] && LEVEL=teste
[ -z "$LEVEL" ] && exit 0

TODAY=$(date +%F)
if [ "$LEVEL" != teste ] && [ -f "$STATE/$LEVEL-$TODAY" ]; then exit 0; fi

DETAILS=$(df -h / | tail -1 | awk '{print $3" usados de "$2" ("$5"), "$4" livres"}')
DB=$(docker exec vps-db-1 sh -c 'du -sh /var/lib/postgresql/data 2>/dev/null | cut -f1' 2>/dev/null || echo "?")

case "$LEVEL" in
  urgente) SUBJECT="URGENTE: disco do servidor Zhivago em ${USE}%"
           ACTION="O disco está quase cheio. Se lotar, o site pode parar de salvar dados e fotos. Peça ajuda para liberar espaço ou aumentar o plano da VPS ainda hoje." ;;
  atencao) SUBJECT="Atenção: disco do servidor Zhivago em ${USE}%"
           ACTION="Ainda não é urgente, mas vale planejar: limpar arquivos antigos ou aumentar o plano da VPS nas próximas semanas." ;;
  *)       SUBJECT="Teste: alerta de disco do servidor Zhivago"
           ACTION="Este é só um teste para confirmar que os alertas chegam. Nada precisa ser feito." ;;
esac

TEXT="Servidor Zhivago (VPS)

Disco: ${DETAILS}
Banco de dados: ${DB}

${ACTION}

Você recebe no máximo um aviso por dia para cada nível (70% e 85%).
Enviado automaticamente pelo próprio servidor em $(date '+%d/%m/%Y %H:%M') (horário UTC)."

docker exec -e ALERT_TO="$TO" -e ALERT_SUBJECT="$SUBJECT" -e ALERT_TEXT="$TEXT" vps-api-1 node --input-type=module -e '
import nodemailer from "nodemailer";
const t = nodemailer.createTransport({ host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT) || 587, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
await t.sendMail({ from: `"Zhivago - Servidor" <${process.env.SMTP_USER}>`, to: process.env.ALERT_TO, subject: process.env.ALERT_SUBJECT, text: process.env.ALERT_TEXT });
console.log("enviado");
'

[ "$LEVEL" != teste ] && touch "$STATE/$LEVEL-$TODAY"
find "$STATE" -type f -mtime +7 -delete
echo "$(date '+%F %T') alerta $LEVEL enviado (${USE}%)"
