import { UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Repository } from 'typeorm';
import { OauthClient } from './entities/oauth-client.entity.js';

/**
 * client_id·client_secret 을 확인한다. 인증하지 못하면 null.
 *
 * 🔴 두 값을 `findOneBy` 조건에 그대로 넣지 않는다. TypeORM 은 조건 값이 undefined·null 이면
 *    그 조건을 **버린다** — 시크릿을 안 보내면 시크릿 검사가 사라지고, client_id 까지 비우면
 *    아무 클라이언트나 잡힌다(2026-12-23 발견). 그래서 문자열인지부터 보고 시크릿은 따로 비교한다.
 */
export async function verifyClientCredentials(
  clients: Repository<OauthClient>,
  clientId: unknown,
  clientSecret: unknown,
): Promise<OauthClient | null> {
  if (typeof clientId !== 'string' || !clientId) return null;
  if (typeof clientSecret !== 'string' || !clientSecret) return null;
  const client = await clients.findOneBy({ clientId });
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const matches = timingSafeEqual(digest(clientSecret), digest(client?.clientSecret ?? ''));
  return client?.clientSecret && matches ? client : null;
}

/**
 * 연동 서비스의 서버 인증: `Authorization: Basic base64(clientId:clientSecret)`.
 * 클라이언트 ID 를 이 자격 증명과 따로(쿼리·본문으로) 받지 않는다.
 */
export async function authenticateServiceClient(
  clients: Repository<OauthClient>,
  authorization: string | undefined,
): Promise<OauthClient> {
  if (!authorization?.startsWith('Basic ') || authorization.length > 4096) {
    throw new UnauthorizedException('서비스 인증이 필요합니다.');
  }
  const credentials = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
  const separator = credentials.indexOf(':');
  if (separator < 1) throw new UnauthorizedException('서비스 인증에 실패했습니다.');
  const client = await verifyClientCredentials(
    clients,
    credentials.slice(0, separator),
    credentials.slice(separator + 1),
  );
  if (!client) throw new UnauthorizedException('서비스 인증에 실패했습니다.');
  return client;
}
