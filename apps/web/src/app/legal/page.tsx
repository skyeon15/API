import Link from 'next/link';
import { fetchLegalServices, formatLegalDate } from '@/lib/legal';

export const dynamic = 'force-dynamic';

export const metadata = { title: '약관·정책' };

export default async function LegalHubPage() {
  const services = await fetchLegalServices();
  // 플랫폼 문서는 모든 서비스에 공통으로 적용된다. 서비스가 따로 두지 않은 문서는 공통 문서로 안내한다
  const common = services.find((s) => s.id === 'platform');

  return (
    <main className="min-h-screen bg-muted/40 py-10 px-4">
      <div className="mx-auto max-w-3xl">
        <header className="mb-6">
          <h1 className="text-3xl font-bold">약관·정책</h1>
          <p className="text-sm text-muted-foreground mt-2">
            파란대나무숲이 운영하는 서비스의 이용약관과 개인정보처리방침을 한곳에서 확인할 수 있습니다.
          </p>
        </header>

        <div className="space-y-4">
          {services.map((service) => (
            <section key={service.id} className="bg-background rounded-lg border p-6">
              <h2 className="text-lg font-semibold">
                {service.name}
                {service.id === 'platform' && (
                  <span className="ml-2 align-middle text-xs font-normal text-muted-foreground">
                    모든 서비스 공통 적용
                  </span>
                )}
              </h2>
              <p className="text-sm text-muted-foreground">
                운영: {service.operator}
                {service.url && (
                  <>
                    {' · '}
                    <a href={service.url} className="underline" target="_blank" rel="noopener noreferrer">
                      {service.url.replace(/^https?:\/\//, '')}
                    </a>
                  </>
                )}
              </p>
              <ul className="mt-4 divide-y">
                {service.id !== 'platform' &&
                  common?.documents
                    // 통합본으로 합쳐진 문서는 아래 서비스 문서 줄이 이미 공통 문서를 가리킨다
                    .filter((doc) => !service.documents.some((own) => own.id === doc.id && own.merged))
                    .map((doc) => (
                      <li key={`common-${doc.id}`} className="flex flex-wrap items-baseline justify-between gap-x-4 py-2">
                        <Link href={`/legal/platform/${doc.id}`} className="font-medium underline">
                          공통 {doc.title}
                        </Link>
                        <span className="text-sm text-muted-foreground">
                          {formatLegalDate(doc.currentVersion)} 시행
                        </span>
                      </li>
                    ))}
                {service.documents.map((doc) => {
                  const upcoming = doc.versions.find((v) => v.status === 'upcoming');
                  return (
                    <li key={doc.id} className="flex flex-wrap items-baseline justify-between gap-x-4 py-2">
                      <Link href={`/legal/${service.id}/${doc.id}`} className="font-medium underline">
                        {doc.title}
                      </Link>
                      <span className="text-sm text-muted-foreground">
                        {doc.merged ? '통합 방침 적용' : `${formatLegalDate(doc.currentVersion)} 시행`}
                        {doc.mergedInto && !doc.merged && (
                          <>
                            {' · '}
                            <Link
                              href={`/legal/${doc.mergedInto.service}/${doc.mergedInto.document}?version=${doc.mergedInto.since}`}
                              className="underline"
                            >
                              {formatLegalDate(doc.mergedInto.since)}부터 통합 방침 적용
                            </Link>
                          </>
                        )}
                        {upcoming && (
                          <>
                            {' · '}
                            <Link
                              href={`/legal/${service.id}/${doc.id}?version=${upcoming.version}`}
                              className="underline"
                            >
                              {formatLegalDate(upcoming.version)} 개정 예정
                            </Link>
                          </>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </main>
  );
}
