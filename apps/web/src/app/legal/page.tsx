import Link from 'next/link';
import { fetchLegalServices, formatLegalDate } from '@/lib/legal';

export const dynamic = 'force-dynamic';

export const metadata = { title: '약관·정책' };

export default async function LegalHubPage() {
  const services = await fetchLegalServices();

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
              <h2 className="text-lg font-semibold">{service.name}</h2>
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
