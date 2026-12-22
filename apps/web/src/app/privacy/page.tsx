import { notFound } from 'next/navigation';
import { LegalDocumentView } from '@/components/legal-document-view';
import { fetchLegalDocument } from '@/lib/legal';

// 본문 원본은 API 의 legal 저장소다(apps/api/legal/platform/privacy). 이 주소는 그대로 두고 본문만 받아 그린다.
export const dynamic = 'force-dynamic';

export const metadata = {
  title: '개인정보처리방침',
};

export default async function Page() {
  const doc = await fetchLegalDocument('platform', 'privacy');
  if (!doc) notFound();
  return <LegalDocumentView doc={doc} />;
}
