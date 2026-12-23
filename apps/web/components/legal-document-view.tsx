import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { formatLegalDate, type LegalDocument } from '@/lib/legal';

const STATUS_LABEL = { current: '현행', upcoming: '시행 예정', past: '지난 판' } as const;

/** 약관·방침 한 편. `/terms`·`/privacy`·`/legal/…` 이 함께 쓴다 */
export function LegalDocumentView({ doc }: { doc: LegalDocument }) {
  const status = doc.versions.find((v) => v.version === doc.version)?.status ?? 'current';
  const base = `/legal/${doc.service.id}/${doc.id}`;

  return (
    <main className="min-h-screen bg-muted/40 py-10 px-4">
      <article className="mx-auto max-w-3xl bg-background rounded-lg border p-8 leading-relaxed">
        <header className="mb-8">
          <p className="text-sm text-muted-foreground">
            <Link href="/legal" className="underline hover:text-foreground">
              약관·정책
            </Link>
            {' · '}
            {doc.service.name}
          </p>
          <h1 className="text-3xl font-bold mt-1">{doc.title}</h1>
          <p className="text-sm text-muted-foreground mt-2">
            시행일: {formatLegalDate(doc.version)}
            {status !== 'current' && ` (${STATUS_LABEL[status]})`}
          </p>
          {status !== 'current' && (
            <p className="mt-3 rounded-md border bg-muted/60 px-3 py-2 text-sm">
              {status === 'upcoming'
                ? '아직 시행 전인 예고판입니다. '
                : '지금은 적용되지 않는 지난 판입니다. '}
              <Link href={base} className="underline">
                현행 문서 보기
              </Link>
            </p>
          )}
        </header>

        <div
          className="space-y-3 text-sm
            [&_h2]:text-lg [&_h2]:font-semibold [&_h2]:mt-8 [&_h2]:mb-2
            [&_h3]:font-semibold [&_h3]:mt-5 [&_h3]:mb-1
            [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:space-y-1
            [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:space-y-1
            [&_li>ul]:mt-1 [&_li>ol]:mt-1
            [&_a]:underline [&_a]:break-all
            [&_table]:w-full [&_table]:min-w-[32rem] [&_table]:border-collapse [&_table]:my-3
            [&_th]:border [&_th]:bg-muted/60 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left
            [&_td]:border [&_td]:px-3 [&_td]:py-2 [&_td]:align-top [&_td]:[overflow-wrap:anywhere]"
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              // 표가 화면보다 넓으면 잘리지 않고 표 안에서만 가로로 넘긴다
              table: ({ children }) => (
                <div className="overflow-x-auto">
                  <table>{children}</table>
                </div>
              ),
            }}
          >
            {doc.markdown}
          </ReactMarkdown>
        </div>

        {doc.versions.length > 1 && (
          <footer className="mt-10 border-t pt-6">
            <h2 className="text-sm font-semibold mb-2">개정 이력</h2>
            <ul className="text-sm space-y-1">
              {doc.versions.map((v) => (
                <li key={v.version}>
                  <Link
                    href={v.status === 'current' ? base : `${base}?version=${v.version}`}
                    className={v.version === doc.version ? 'font-semibold' : 'underline'}
                  >
                    {formatLegalDate(v.version)} 시행
                  </Link>
                  <span className="text-muted-foreground"> · {STATUS_LABEL[v.status]}</span>
                </li>
              ))}
            </ul>
          </footer>
        )}
      </article>
    </main>
  );
}
