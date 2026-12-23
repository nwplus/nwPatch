#!/usr/bin/env bash
# Sets up the user the agent and the target's build run as:
# no sudo, and outbound traffic limited to the hosts in <hosts file> (one a line).
# usage: scripts/agent-sandbox.sh <user> <hosts file>
set -euo pipefail
user="$1"
hosts="$2"

id "$user" >/dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash "$user"
# Not in sudo or admin, and no sudoers entry: it can't become root or read the runner's memory.
if sudo -l -U "$user" 2>/dev/null | grep -q "may run"; then
  echo "$user can use sudo" >&2
  exit 1
fi
uid="$(id -u "$user")"

# GitHub's image leaves a lot of folders in both open to everyone (/usr/local/bin is one), and the runner's
# own commands are in them. Later steps run as the runner, some with sudo, so a fake command left there by
# the agent's code would run as them.
sudo chmod -R o-w /opt /usr

# dnsmasq answers the user's DNS, and puts the IPs of every listed host (and its subdomains) into
# an ipset as it answers, so hosts whose IPs rotate stay reachable. Everything else is NXDOMAIN.
# A host listed as "=name" is that name alone, with the addresses it has now.
conf="$(mktemp)"
upstream="$(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf)"
sudo ipset create hotfix-agent hash:ip family inet -exist
{
  echo "listen-address=127.0.0.2"
  echo "port=53"
  echo "bind-interfaces"
  echo "no-resolv"
  echo "no-hosts"
  echo "filter-AAAA"
  echo "address=/#/"
  # The canary sets this: every name turned away is logged as "config <name> is NXDOMAIN".
  if [[ -n "${DNS_LOG:-}" ]]; then printf 'log-queries\nlog-facility=%s\n' "$DNS_LOG"; fi
  while read -r host; do
    [[ -z "$host" ]] && continue
    if [[ "$host" == =* ]]; then
      # Local only, so its subdomains get no answer, unless a listed host is more specific.
      host="${host#=}"
      echo "local=/$host/"
      for ip in $(getent ahostsv4 "$host" | awk '{ print $1 }' | sort -u); do
        echo "host-record=$host,$ip"
        sudo ipset add hotfix-agent "$ip" -exist >/dev/null
      done
      continue
    fi
    echo "server=/$host/$upstream"
    echo "ipset=/$host/hotfix-agent"
  done < "$hosts"
} > "$conf"
sudo dnsmasq --conf-file="$conf" --pid-file=/tmp/hotfix-dnsmasq.pid >/dev/null 2>"$conf.err" || { cat "$conf.err" >&2; exit 1; }

# Its DNS goes to dnsmasq, whatever resolver it asks. Inserted so rules already on the runner
# can't match first.
for proto in udp tcp; do
  sudo iptables -t nat -I OUTPUT -m owner --uid-owner "$uid" -p "$proto" --dport 53 -j DNAT --to-destination 127.0.0.2:53
done

for t in iptables ip6tables; do
  sudo "$t" -N HOTFIX_AGENT
  sudo "$t" -A HOTFIX_AGENT -o lo -j ACCEPT
  sudo "$t" -A HOTFIX_AGENT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
done
# shortcut: the set holds IPs, and CDN frontends (Google, Cloudflare) serve other sites on them
# by SNI. Upgrade to an SNI-checking proxy if egress has to stop a hostile agent.
sudo iptables -A HOTFIX_AGENT -p tcp -m multiport --dports 80,443 -m set --match-set hotfix-agent dst -j ACCEPT
for t in iptables ip6tables; do
  sudo "$t" -A HOTFIX_AGENT -j REJECT
  sudo "$t" -I OUTPUT -m owner --uid-owner "$uid" -j HOTFIX_AGENT
done

# systemd-resolved answers any name over its own sockets, which the DNAT can't see.
for sock in /run/systemd/resolve/io.systemd.Resolve /run/dbus/system_bus_socket; do
  [[ -S "$sock" ]] && sudo setfacl -m "u:$user:---" "$sock"
done

# Output is thrown away so a failure can't print a host name.
as_user() { sudo -u "$user" "$@" >/dev/null 2>&1; }
first="$(head -n 1 "$hosts")"
fail() { echo "egress self-check failed: $1" >&2; exit 1; }
as_user getent ahostsv4 "$first" || fail "a listed host doesn't resolve"
as_user curl -sS -o /dev/null --max-time 10 "https://$first" || fail "a listed host doesn't connect"
as_user getent ahostsv4 example.com && fail "an unlisted name resolves"
as_user curl -sS -o /dev/null --max-time 5 https://9.9.9.9 && fail "an unlisted ip connects"
for sock in /run/systemd/resolve/io.systemd.Resolve /run/dbus/system_bus_socket; do
  [[ -S "$sock" ]] && as_user socat -u OPEN:/dev/null "UNIX-CONNECT:$sock" && fail "the agent user can reach systemd-resolved"
done
[[ "$(sysctl -n kernel.yama.ptrace_scope 2>/dev/null || echo 0)" -ge 1 ]] || fail "the agent can ptrace the runner"
# Nor any folder above one the runner's commands come from, which it could swap for its own.
IFS=: read -ra folders <<< "$PATH"
for folder in "${folders[@]}"; do
  while [[ "$folder" == /?* ]]; do
    as_user test -w "$folder" && fail "the agent user can write to $folder, which is on the runner's PATH"
    folder="$(dirname "$folder")"
  done
done
# What Claude Code signs in with goes in on a pipe like this one, next to the target's own code running as
# the same user. The runner made it, so that code can't open it.
{ sleep 3 | sudo -n -u "$user" sleep 3; } >/dev/null 2>&1 &
sleep 1
pid="$(pgrep -nu "$user" -x sleep)" || fail "the pipe check didn't start"
as_user test -r "/proc/$pid/fd/0" && fail "the agent user can open the runner's pipe"
wait
echo "sandbox ready for $user"
