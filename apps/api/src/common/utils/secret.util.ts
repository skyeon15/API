import { createHash, timingSafeEqual } from 'node:crypto';

/** 요청에서 온 비밀값 비교. 문자열이 아니거나 어느 한쪽이라도 비어 있으면 불일치다. */
export function secretEquals(given: unknown, expected: string | null | undefined): boolean {
  if (typeof given !== 'string' || !given || !expected) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}
