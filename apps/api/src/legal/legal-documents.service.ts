import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type LegalDocumentKind = 'agree' | 'notice';

interface DocumentDefinition {
  id: string;
  title: string;
  /** `agree` 동의가 필요한 문서 · `notice` 고지 대상(개인정보처리방침) */
  kind: LegalDocumentKind;
  /**
   * 이 시행일 이후 판에 동의한 기록이 있어야 한다. 비우면 어느 판이든 한 번 동의했으면 된다.
   * 이용자에게 불리한 개정을 낼 때만 그 판의 시행일로 올린다 — 그때 기존 회원에게 동의 화면이 다시 뜬다.
   */
  requiredSince?: string;
}

interface ServiceDefinition {
  id: string;
  name: string;
  operator: string;
  url?: string;
  /**
   * `platform`(기본) 이면 통합 로그인이 서비스 첫 연결 때 동의 화면을 띄우고 기록한다.
   * `service` 는 그 서비스가 자기 화면에서 동의를 받고 기록하는 경우다 — 여기서는 문서만 공개하고 묻지 않는다.
   */
  consentAt?: 'platform' | 'service';
  /**
   * 마케팅 정보 수신 동의(선택)를 받는 서비스면 동의 화면 체크박스에 보일 한 줄.
   * 설명을 따로 두지 않으므로 무엇을 어느 수단으로 보내는지 이 한 줄에 담는다.
   */
  marketing?: { label: string };
  documents: DocumentDefinition[];
}

interface LoadedDocument extends DocumentDefinition {
  /** 시행일 오름차순 */
  versions: { version: string; markdown: string; translations: Record<string, string> }[];
}

interface LoadedService extends Omit<ServiceDefinition, 'documents'> {
  documents: LoadedDocument[];
}

// `<시행일>.md` 가 한국어 원본, `<시행일>.<언어>.md` 는 번역본이다
const VERSION_FILE = /^(\d{4}-\d{2}-\d{2})(?:\.([a-z]{2}))?\.md$/;

/**
 * 약관·방침 원본 저장소. `legal/index.json` 이 서비스와 문서 목록이고,
 * 본문은 `legal/<서비스>/<문서>/<시행일>.md` 다. 파일 이름이 곧 판 번호다.
 *
 * 문서를 고칠 때는 기존 파일을 덮어쓰지 않고 새 시행일 파일을 추가한다 —
 * 동의 기록이 판 번호로 본문을 가리키므로, 덮어쓰면 «그때 동의한 내용»을 잃는다.
 * 시행일이 미래인 파일은 예고판으로 함께 공개되고 그날부터 현행이 된다.
 * 번역본(`<시행일>.en.md`)은 참고용이고, 판 번호와 동의 기록은 한국어 원본 기준이다.
 */
@Injectable()
export class LegalDocumentsService implements OnModuleInit {
  private services: LoadedService[] = [];

  // 🔴 `public` 과 같은 규칙이다(app.module 의 ServeStaticModule) — 개발은 apps/api,
  //    운영 이미지는 /app 이 cwd 라 Dockerfile 이 legal 을 /app/legal 로 복사한다.
  private readonly root = join(process.cwd(), 'legal');

  async onModuleInit() {
    const index = JSON.parse(
      await readFile(join(this.root, 'index.json'), 'utf8'),
    ) as { services: ServiceDefinition[] };

    this.services = await Promise.all(
      index.services.map(async (service) => ({
        ...service,
        documents: await Promise.all(
          service.documents.map((doc) => this.loadDocument(service.id, doc)),
        ),
      })),
    );
  }

  private async loadDocument(
    serviceId: string,
    doc: DocumentDefinition,
  ): Promise<LoadedDocument> {
    const dir = join(this.root, serviceId, doc.id);
    const files = (await readdir(dir)).filter((f) => VERSION_FILE.test(f)).sort();
    const versions: LoadedDocument['versions'] = [];
    for (const file of files) {
      const [, version, locale] = file.match(VERSION_FILE)!;
      if (locale) continue;
      versions.push({
        version,
        markdown: await readFile(join(dir, file), 'utf8'),
        translations: {},
      });
    }
    // 목록에는 있는데 본문이 없으면 부팅에서 멈춘다 — 빈 약관 페이지로 조용히 나가면 안 된다
    if (versions.length === 0) throw new Error(`약관 본문이 없습니다: ${dir}`);
    for (const file of files) {
      const [, version, locale] = file.match(VERSION_FILE)!;
      const target = versions.find((v) => v.version === version);
      if (locale && target) {
        target.translations[locale] = await readFile(join(dir, file), 'utf8');
      }
    }
    return { ...doc, versions };
  }

  /** 오늘 날짜(KST). 시행일 비교에만 쓴다 */
  private today(): string {
    return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  /** 현행판 = 시행일이 오늘 이하인 것 중 가장 최근. 전부 미래면 가장 이른 판 */
  private currentOf(doc: LoadedDocument) {
    const today = this.today();
    const effective = doc.versions.filter((v) => v.version <= today);
    return effective[effective.length - 1] ?? doc.versions[0];
  }

  private findDocument(serviceId: string, documentId: string) {
    const service = this.services.find((s) => s.id === serviceId);
    const doc = service?.documents.find((d) => d.id === documentId);
    if (!service || !doc) throw new NotFoundException('문서를 찾을 수 없습니다.');
    return { service, doc };
  }

  private summarize(doc: LoadedDocument) {
    const current = this.currentOf(doc);
    return {
      id: doc.id,
      title: doc.title,
      kind: doc.kind,
      currentVersion: current.version,
      // 최신순. 현행보다 뒤의 판은 예고판이다
      versions: doc.versions
        .map((v) => ({
          version: v.version,
          status:
            v.version === current.version
              ? 'current'
              : v.version > current.version
                ? 'upcoming'
                : 'past',
        }))
        .reverse(),
    };
  }

  list() {
    return this.services.map((service) => ({
      id: service.id,
      name: service.name,
      operator: service.operator,
      url: service.url ?? null,
      consentAt: service.consentAt ?? 'platform',
      marketing: service.marketing ?? null,
      documents: service.documents.map((doc) => this.summarize(doc)),
    }));
  }

  get(serviceId: string, documentId: string, version?: string, locale?: string) {
    const { service, doc } = this.findDocument(serviceId, documentId);
    const current = this.currentOf(doc);
    const found = version
      ? doc.versions.find((v) => v.version === version)
      : current;
    if (!found) throw new NotFoundException('해당 시행일의 문서가 없습니다.');
    return {
      service: { id: service.id, name: service.name, operator: service.operator },
      ...this.summarize(doc),
      version: found.version,
      // 번역본이 없는 언어는 한국어 원본을 준다
      locale: locale && found.translations[locale] ? locale : 'ko',
      locales: ['ko', ...Object.keys(found.translations)],
      markdown: (locale && found.translations[locale]) || found.markdown,
    };
  }

  /**
   * 동의를 기록해도 되는 판인지 확인하고 문서 종류를 돌려준다.
   * 현행판과 예고판만 받는다 — 지난 판에 새로 동의하는 것은 화면이 낡았다는 뜻이다.
   */
  assertConsentable(serviceId: string, documentId: string, version: string) {
    const { doc } = this.findDocument(serviceId, documentId);
    const current = this.currentOf(doc);
    const known = doc.versions.some((v) => v.version === version);
    if (!known || version < current.version) {
      throw new NotFoundException('동의할 수 없는 문서 판입니다. 새로 고친 뒤 다시 시도해 주세요.');
    }
    return doc.kind;
  }

  /**
   * 통합 로그인이 동의를 받아야 하는 그 서비스의 현행 문서들.
   * 목록에 없는 서비스와 자기 화면에서 동의를 받는 서비스(`consentAt: service`)는 빈 배열이다.
   */
  currentDocuments(serviceId: string) {
    const service = this.services.find((s) => s.id === serviceId);
    if (!service || service.consentAt === 'service') return [];
    return service.documents.map((doc) => ({
      service: serviceId,
      serviceName: service.name,
      document: doc.id,
      title: doc.title,
      kind: doc.kind,
      version: this.currentOf(doc).version,
      requiredSince: doc.requiredSince ?? doc.versions[0].version,
    }));
  }

  /** 마케팅 수신 동의를 받는 서비스면 그 문구 */
  marketingOf(serviceId: string) {
    const service = this.services.find((s) => s.id === serviceId);
    return service?.marketing && service.consentAt !== 'service'
      ? { service: service.id, serviceName: service.name, ...service.marketing }
      : null;
  }
}
