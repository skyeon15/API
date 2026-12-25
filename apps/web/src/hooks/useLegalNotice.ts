'use client';

import { useEffect, useState } from 'react';
import { CONFIG } from '@/lib/constants';
import { apiFetch } from '@/lib/api';

const API_BASE = CONFIG.API_BASE;
const PENDING_KEY = 'legal_notice_pressed';

export interface LegalNoticeDocument {
  service: string;
  document: string;
  title: string;
  href: string;
}

const PLATFORM_DOCUMENTS: LegalNoticeDocument[] = [
  { service: 'platform', document: 'terms', title: '이용약관', href: '/terms' },
  { service: 'platform', document: 'privacy', title: '개인정보처리방침', href: '/privacy' },
];

interface ServiceSummary {
  id: string;
  name: string;
  documents: { id: string; title: string; kind: string; merged: boolean }[];
}

/** 화면에 안내할 문서. 로그인하려는 서비스에 전용 약관이 있으면(햅삐플랜) 함께 보여 준다. */
export function useLegalNotice(clientId: string | null): LegalNoticeDocument[] {
  const [documents, setDocuments] = useState(PLATFORM_DOCUMENTS);

  useEffect(() => {
    if (!clientId) return;
    let mounted = true;
    fetch(`${API_BASE}/legal/documents`)
      .then((res) => (res.ok ? res.json() : { services: [] }))
      .then(({ services }: { services: ServiceSummary[] }) => {
        const service = services.find((s) => s.id === clientId && s.id !== 'platform');
        const own = (service?.documents ?? [])
          .filter((doc) => doc.kind === 'agree' && !doc.merged)
          .map((doc) => ({
            service: service!.id,
            document: doc.id,
            title: `${service!.name} ${doc.title}`,
            href: `/legal/${service!.id}/${doc.id}`,
          }));
        if (mounted && own.length) {
          setDocuments([PLATFORM_DOCUMENTS[0], ...own, PLATFORM_DOCUMENTS[1]]);
        }
      })
      .catch(() => {});
    return () => { mounted = false; };
  }, [clientId]);

  return documents;
}

/** 안내를 보고 누른 사실을 적는다. 🔴 화면에 실제로 보여 준 문서만 넘긴다. 판은 서버가 정한다. */
export function recordLegalConsent(
  documents: Pick<LegalNoticeDocument, 'service' | 'document'>[],
  method: 'login' | 'signup' | 'sso_connect',
) {
  return apiFetch(`${API_BASE}/legal/consents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      documents: documents.map(({ service, document }) => ({ service, document })),
      method,
    }),
    keepalive: true, // 로그인 직후 다른 주소로 떠나도 요청은 끝까지 간다
  });
}

/** 로그인 버튼을 누른 때. 아직 누구인지 모르므로 이 탭에 맡겨 두고 로그인된 뒤에 적는다. */
export function markLoginNotice(documents: LegalNoticeDocument[]) {
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(documents));
  } catch { /* 저장소를 막은 브라우저. 로그인은 막지 않는다 */ }
}

export function clearLoginNotice() {
  try {
    sessionStorage.removeItem(PENDING_KEY);
  } catch { /* 위와 같다 */ }
}

/** 맡겨 둔 것이 있을 때만 적는다. 실패해도 로그인을 막지 않는다(다음 로그인 때 다시 적힌다). */
export function flushLoginNotice() {
  try {
    const pending = sessionStorage.getItem(PENDING_KEY);
    clearLoginNotice();
    if (pending) recordLegalConsent(JSON.parse(pending), 'login').catch(() => {});
  } catch { /* 위와 같다 */ }
}
