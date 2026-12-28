#!/bin/sh
# iptables, iptables-save, iptables-restore, ip6tables, ip6tables-save, ip6tables-restore im Gateway-Image.
# Zwei Fassungen liegen bereit: über nf_tables (Paket iptables) und legacy (x_tables, für Synology DSM und
# alte Kernel). Welche der Kernel dieses Hosts kann, prüft das Gateway einmal beim Start (src/platform/iptables.js)
# und schreibt es nach /run/gc-iptables; hier wird nur weitergereicht. So nehmen Gateway, Skripte und
# `docker exec` immer dieselbe Fassung. Ohne Wahl (anderer Dienst, anderer Befehl): legacy wie bisher.
b="${GC_IPTABLES_BACKEND:-}"
if [ -z "$b" ] && [ -r /run/gc-iptables ]; then read -r b </run/gc-iptables; fi
case "$b" in
  nft) exec /usr/sbin/xtables-nft-multi "${0##*/}" "$@" ;;
  *)   exec /usr/local/bin/xtables-legacy-multi "${0##*/}" "$@" ;;
esac
