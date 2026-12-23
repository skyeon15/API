import { lookup } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, buildConnector } from 'undici';

/** 인터넷에 공개된 주소인지. 사설망·루프백·링크로컬·테일넷(100.64/10)·메타데이터 주소는 아니다 */
export function isPublicAddress(address: string) {
  try {
    return ipaddr.process(address).range() === 'unicast';
  } catch {
    return false;
  }
}

/** URL 의 호스트 칸만 보고 내부 주소임이 분명한지(등록할 때 바로 알려 주는 용도). 실제 차단은 publicFetch 가 한다 */
export function isInternalHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return isIP(host) ? !isPublicAddress(host) : host === 'localhost' || host.endsWith('.localhost');
}

const blocked = (host: string) => new Error(`내부 주소로는 연결할 수 없습니다: ${host}`);

// 이름을 푼 결과를 검사하고 바로 그 주소로 연결한다. 미리 검사한 뒤 따로 연결하면
// 그 사이에 DNS 응답을 내부 주소로 바꿔칠 수 있다
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(blocked(hostname), '', 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

const connect = buildConnector({ lookup: publicLookup });

// 리다이렉트로 옮겨 간 주소도 새 연결이라 같은 검사를 받는다
const dispatcher = new Agent({
  connect: (options, callback) => {
    // IP 를 직접 적은 주소는 이름 풀이를 거치지 않으므로 따로 막는다
    if (isInternalHost(options.hostname)) return callback(blocked(options.hostname), null);
    connect(options, callback);
  },
});

/** 회원이 적은 주소로 요청할 때 쓰는 fetch. 우리 서버 안쪽이나 내부망으로는 연결하지 않는다 */
export function publicFetch(url: string, init: RequestInit = {}) {
  return fetch(url, { ...init, dispatcher } as RequestInit);
}
