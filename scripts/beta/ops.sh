#!/usr/bin/env bash
set -euo pipefail
umask 077
base=/opt/prismagent-api
etc=/etc/prismagent-api
backups=/var/backups/prismagent-api
unit=prismagent-api.service

# Never source credentials into the maintenance shell.
manage() { runuser -u prismagent-api -- "$base/node" --env-file="$etc/runtime.env" "$base/current/scripts/beta/manage.mjs" "$@"; }
compose() { docker compose -p prismagent-db --env-file "$etc/mysql.env" -f "$etc/compose.yaml" "$@"; }
switch_link() {
  ln -s "$1" "$base/.$2.$$"
  mv -Tf "$base/.$2.$$" "$base/$2"
}
start_checked() { systemctl start "$unit" && manage health; }
quiesce() {
  manage close || return 1
  if systemctl is-active --quiet "$unit"; then manage drain || return 1; fi
  systemctl stop "$unit"
}
dump_pair() {
  local stem="$backups/prism-beta-$(date +%s%3N)-$(openssl rand -hex 8)" name db file
  for name in primary evaluation; do
    db=prism_p1_beta
    if [[ $name == evaluation ]]; then db+=_evaluation; fi
    file="$stem-$name.sql.gz"
    compose exec -T mysql sh -ec 'export MYSQL_PWD="$MYSQL_PASSWORD"; exec mysqldump -u prism -h127.0.0.1 --default-character-set=utf8mb4 --single-transaction --set-gtid-purged=OFF --no-tablespaces --skip-lock-tables --hex-blob --skip-comments "$1"' sh "$db" | gzip >"$file.tmp" || return 1
    gzip -t "$file.tmp" || return 1
  done
  for name in primary evaluation; do
    file="$stem-$name.sql.gz"
    mv "$file.tmp" "$file" || return 1
  done
  "$base/node" --env-file="$etc/runtime.env" "$base/current/scripts/beta/manage.mjs" rotate
}
maintain() {
  local action=$1 next=${2:-} old='' before=close
  if [[ -L $base/current ]]; then old=$(readlink -f "$base/current"); fi
  if [[ $action == rollback ]]; then next=$(readlink -f "$base/previous"); fi
  if [[ $action == activate || $action == rollback ]]; then
    [[ $next == "$base/releases/"* && -f $next/pages/index.html && -f $next/apps/api/src/serve.ts && -f $next/scripts/beta/manage.mjs ]] || return 2
  else
    [[ -n $old ]] || return 2
    next=$old
  fi
  if [[ -n $old ]]; then
    before=$(manage state) || return 1
    quiesce || return 1
    if ! dump_pair; then
      start_checked && manage "$before"
      echo 'backup failed, release unchanged' >&2
      return 1
    fi
  fi
  switch_link "$next" current
  if ! start_checked; then
    systemctl stop "$unit"
    if [[ -n $old && $old != "$next" ]]; then
      switch_link "$old" current
      start_checked || return 1
      manage "$before"
    fi
    echo 'release health check failed' >&2
    return 1
  fi
  if [[ -n $old && $old != "$next" ]]; then switch_link "$old" previous; fi
  manage "$before"
}
main() {
  [[ $EUID == 0 ]] || { echo 'run on ECS as root' >&2; exit 2; }
  exec 9>/run/lock/prismagent-api.lock
  flock -n 9 || exit 2
  case ${1:-} in
    db)
      compose up -d --wait mysql
      key=$(compose exec -T mysql cat /var/lib/mysql/public_key.pem)
      openssl pkey -pubin -noout <<<"$key"
      printf 'P1_DB_PUBLIC_KEY="%s"\n' "$key" >"$etc/mysql-key.env.new"
      mv "$etc/mysql-key.env.new" "$etc/mysql-key.env" ;;
    activate)
      [[ ${2:-} =~ ^[0-9a-f]{8,40}$ ]] || exit 2
      maintain activate "$base/releases/$2" ;;
    rollback|restart|backup) maintain "$1" ;;
    health|state|close|site) manage "$1" ;;
    open) manage health; manage open ;;
    *) echo 'db | activate SHA | restart | rollback | open | close | state | site | health | backup' >&2; exit 2 ;;
  esac
}
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
