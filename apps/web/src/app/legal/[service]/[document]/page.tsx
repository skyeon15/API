import { notFound } from 'next/navigation';
import { LegalDocumentView } from '@/components/legal-document-view';
import { fetchLegalDocument } from '@/lib/legal';

// 본문은 실행 중인 API 에서 받는다. 이미지 빌드 때는 API 가 떠 있지 않으므로 미리 굽지 않는다
export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ service: string; document: string }>;
  searchParams: Promise<{ version?: string }>;
}

export async function generateMetadata({ params, searchParams }: Props) {
  const { service, document } = await params;
  const doc = await fetchLegalDocument(service, document, (await searchParams).version);
  return { title: doc ? `${doc.title} · ${doc.service.name}` : '약관·정책' };
}

export default async function LegalDocumentPage({ params, searchParams }: Props) {
  const { service, document } = await params;
  const doc = await fetchLegalDocument(service, document, (await searchParams).version);
  if (!doc) notFound();
  return <LegalDocumentView doc={doc} />;
}
