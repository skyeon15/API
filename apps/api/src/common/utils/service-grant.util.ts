import type { Repository } from 'typeorm';
import type { ApiServiceGrant } from '../../admin/entities/api-service-grant.entity.js';
import { UserStatus } from '../../users/entities/user.entity.js';

/** 관리자가 이 회원에게 열어 준 API 인지. 탈퇴·차단된 회원은 권한이 남아 있어도 막는다. */
export async function hasServiceGrant(
  grants: Repository<ApiServiceGrant>,
  userId: string | null | undefined,
  service: string,
): Promise<boolean> {
  if (!userId) return false; // 🔴 TypeORM 은 빈 조건을 버린다
  return grants.exists({
    where: { userId, service, user: { status: UserStatus.ACTIVE } },
  });
}
