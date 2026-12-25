import { useEffect, useState } from 'react';
import { CONFIG } from '@/lib/constants';

/** 파란대나무숲 CI 심볼 */
const DEFAULT_LOGO = '/favicon.svg';

/** 서비스 로고. 관리 콘솔에 등록한 로고 → 그 서비스의 파비콘 → 파란대나무숲 CI 순서(API 가 고른다). */
export function ServiceLogo({ clientId, name, className }: {
  clientId?: string | null;
  name?: string;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [clientId]);

  const src = clientId && !failed
    ? `${CONFIG.API_BASE}/auth/client/${encodeURIComponent(clientId)}/logo`
    : DEFAULT_LOGO;
  return <img src={src} alt={name || '파란대나무숲'} className={className} onError={() => setFailed(true)} />;
}
