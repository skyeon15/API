import { Fragment } from 'react';
import type { LegalNoticeDocument } from '@/src/hooks/useLegalNotice';

/** «이용약관, 햅삐플랜 이용약관 및 개인정보처리방침» 링크 묶음 */
export function LegalNoticeLinks({ documents }: { documents: LegalNoticeDocument[] }) {
  return documents.map((doc, index) => (
    <Fragment key={doc.href}>
      {index > 0 && (index === documents.length - 1 ? ' 및 ' : ', ')}
      <a
        href={doc.href}
        target="_blank"
        rel="noopener noreferrer"
        className="underline hover:text-foreground"
      >
        {doc.title}
      </a>
    </Fragment>
  ));
}
