// 약관·방침 조회. 원본은 API 의 legal 저장소 하나다(apps/api/legal).
// 서버 컴포넌트에서 부르므로 브라우저용 상대경로(/api)가 아니라 web 서버의 내부 프록시 타깃으로 간다.

const API_TARGET = process.env.API_PROXY_TARGET || 'http://localhost:10151';

export type LegalVersionStatus = 'current' | 'upcoming' | 'past';

export interface LegalDocumentSummary {
  id: string;
  title: string;
  kind: 'agree' | 'notice';
  currentVersion: string;
  versions: { version: string; status: LegalVersionStatus }[];
  /** 다른 문서로 합쳐질 예정이거나 이미 합쳐진 문서. `merged` 가 true 면 현행 본문은 그 문서다 */
  mergedInto: { service: string; document: string; since: string } | null;
  merged: boolean;
}

export interface LegalService {
  id: string;
  name: string;
  operator: string;
  url: string | null;
  documents: LegalDocumentSummary[];
}

export interface LegalDocument extends LegalDocumentSummary {
  service: { id: string; name: string; operator: string };
  version: string;
  markdown: string;
}

async function getJson<T>(path: string): Promise<T | null> {
  const res = await fetch(`${API_TARGET}${path}`, { next: { revalidate: 300 } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`약관을 불러오지 못했습니다 (${res.status})`);
  return res.json() as Promise<T>;
}

export async function fetchLegalServices(): Promise<LegalService[]> {
  const data = await getJson<{ services: LegalService[] }>('/legal/documents');
  return data?.services ?? [];
}

export function fetchLegalDocument(service: string, document: string, version?: string) {
  const query = version ? `?version=${encodeURIComponent(version)}` : '';
  return getJson<LegalDocument>(
    `/legal/documents/${encodeURIComponent(service)}/${encodeURIComponent(document)}${query}`,
  );
}

/** `2026-05-16` → `2026년 5월 16일` */
export function formatLegalDate(version: string): string {
  const [y, m, d] = version.split('-').map(Number);
  return `${y}년 ${m}월 ${d}일`;
}
