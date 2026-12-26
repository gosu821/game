import { networkInterfaces } from 'node:os';

const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vboxnet|utun|tun|tap|zt|tailscale|cni|flannel|wsl|hyper|vethernet)/i;

/** LAN IPv4 addresses, most likely Wi-Fi/Ethernet first. */
export function lanAddresses(): string[] {
  const out: { ip: string; rank: number }[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      let rank = VIRTUAL.test(name) ? 10 : 0;
      if (a.address.startsWith('192.168.')) rank -= 3;
      else if (a.address.startsWith('10.')) rank -= 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) rank -= 1;
      out.push({ ip: a.address, rank });
    }
  }
  return out.sort((a, b) => a.rank - b.rank).map((a) => a.ip);
}

export function codespaceUrl(port: number, env = process.env): string | null {
  if (!env.CODESPACE_NAME) return null;
  return `https://${env.CODESPACE_NAME}-${port}.${env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev'}`;
}
