import { BlockList, isIP } from 'node:net';

export type TrustProxy = boolean | number | string[];

/**
 * ¿Es de confianza el par TCP directo (el proxy)? Mismo criterio que `trustProxy` de Fastify:
 * `true` → cualquiera; nº de saltos ≥ 1 → el par directo es un proxy; lista → IP/CIDR.
 */
export function createPeerTrust(trust: TrustProxy): (peer: string | undefined) => boolean {
  if (trust === true) return () => true;
  if (trust === false || trust === 0) return () => false;
  if (typeof trust === 'number') return () => true;
  const list = new BlockList();
  for (const item of trust) {
    const [addr, bits] = item.split('/');
    const family = isIP(addr!) === 6 ? 'ipv6' : 'ipv4';
    if (bits !== undefined) list.addSubnet(addr!, Number(bits), family);
    else list.addAddress(addr!, family);
  }
  return (peer) => {
    if (!peer) return false;
    const ip = unmapV4(peer);
    const family = isIP(ip);
    if (family === 0) return false;
    return list.check(ip, family === 6 ? 'ipv6' : 'ipv4');
  };
}

function unmapV4(ip: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return m ? m[1]! : ip;
}

/** Expande una IPv6 a sus 8 grupos de 16 bits. */
function expandV6(ip: string): number[] | null {
  const [head, tail] = ip.split('::');
  if (tail !== undefined && ip.indexOf('::') !== ip.lastIndexOf('::')) return null;
  const parse = (part: string | undefined) =>
    part ? part.split(':').map((h) => Number.parseInt(h, 16)) : [];
  const a = parse(head);
  const b = parse(tail);
  const fill = tail === undefined ? 0 : 8 - a.length - b.length;
  if (fill < 0) return null;
  const groups = [...a, ...Array<number>(fill).fill(0), ...b];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

/**
 * Clave de límite para una IP: IPv4 tal cual (también si viene mapeada en IPv6) e IPv6 agrupada
 * por su prefijo /64 (un cliente IPv6 suele controlar un /64 entero). Valores no IP se recortan.
 */
export function ipRateKey(raw: string): string {
  const ip = unmapV4(raw.split('%')[0]!.trim());
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family === 6) {
    const groups = expandV6(ip);
    if (groups)
      return `${groups
        .slice(0, 4)
        .map((g) => g.toString(16))
        .join(':')}::/64`;
  }
  return ip.slice(0, 64);
}

/** Clave /48 de una clave de IPv6 agrupada por /64 (`a:b:c:d::/64` → `a:b:c::/48`); si no, null. */
export function v6Prefix48(ipKey: string): string | null {
  const m = /^([0-9a-f]{1,4}:[0-9a-f]{1,4}:[0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/.exec(ipKey);
  return m ? `${m[1]}::/48` : null;
}
