import { UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Repository } from 'typeorm';
import { OauthClient } from './entities/oauth-client.entity.js';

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
  const clientId = credentials.slice(0, separator);
  const suppliedSecret = credentials.slice(separator + 1);
  const client = await clients.findOneBy({ clientId });
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const matches = timingSafeEqual(digest(suppliedSecret), digest(client?.clientSecret ?? ''));
  if (!client?.clientSecret || !suppliedSecret || !matches) {
    throw new UnauthorizedException('서비스 인증에 실패했습니다.');
  }
  return client;
}
