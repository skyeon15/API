import { isIP } from 'node:net';

/**
 * 실제 접속자 IP. X-Forwarded-For 의 맨 앞 값은 접속자가 마음대로 적어 보낼 수 있어 믿지 않는다.
 * 원본 서버는 Cloudflare 를 거친 요청만 받으므로, Cloudflare 가 항상 덮어쓰는 CF-Connecting-IP 로
 * X-Forwarded-For 를 바꿔 둔다 — req.ip·@Ip()·접속 로그가 모두 같은 값을 쓰게 된다.
 * 헤더가 없는 요청(로컬 개발, 서버 내부 호출)은 그대로 둔다.
 */
export function clientIpMiddleware(req: any, _res: any, next: () => void) {
  const ip = req.headers['cf-connecting-ip'];
  if (typeof ip === 'string' && isIP(ip)) req.headers['x-forwarded-for'] = ip;
  next();
}

/**
 * 횟수 제한에 쓰는 접속자 단위. IPv6 은 한 회선이 /64 를 통째로 받아 주소를 계속 바꿀 수 있으므로
 * 앞 64비트로 묶는다. IPv4 를 IPv6 로 적은 주소(::ffff:1.2.3.4)는 IPv4 로 되돌린다.
 */
export function rateLimitIp(ip: string | undefined) {
  const address = (ip || '').replace(/%.*$/, '');
  if (isIP(address) !== 6) return address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1];
  // URL 이 줄임 표기와 대소문자를 한 모양으로 맞춰 준다
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return `${groups.slice(0, 4).join(':')}::/64`;
}
