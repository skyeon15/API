/**
 * 로그인 토큰 서명키. 없거나 짧으면(32자 미만) 부팅을 멈춘다 — 코드에 적힌 기본값으로 뜨면
 * 누구나 아무 회원의 토큰을 만들 수 있다.
 */
export function jwtSecret() {
  const secret = process.env.API_JWT_SECRET || '';
  if (secret.length < 32) {
    throw new Error('API_JWT_SECRET 이 없거나 32자보다 짧아 서버를 시작할 수 없습니다.');
  }
  return secret;
}
