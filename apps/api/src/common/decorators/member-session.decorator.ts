import { SetMetadata } from '@nestjs/common';

export const MEMBER_SESSION_KEY = 'member-session';

/**
 * 로그인한 회원이면 누구나 쓰는 기본 기능(내 정보·내 카드). `ApiKeyOrSessionGuard` 가
 * 세션으로 온 요청에 한해 API 이용 권한(`api_service_grants`)을 묻지 않는다.
 * 붙이지 않은 곳은 세션이어도 `@Service` 권한이 있어야 한다.
 */
export const MemberSession = () => SetMetadata(MEMBER_SESSION_KEY, true);
