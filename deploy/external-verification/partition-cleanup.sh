#!/usr/bin/env bash
# Remove EVERY iptables rule the partition tests added (they all carry the comment "ode-partition"). Safe to run repeatedly.
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
n=0; while read -r r; do [ -n "$r" ] && iptables ${r/-A/-D} && n=$((n+1)); done < <(iptables -S DOCKER-USER | grep -- 'ode-partition')
echo "removed $n rule(s); remaining: $(iptables -S DOCKER-USER | grep -c 'ode-partition')"
