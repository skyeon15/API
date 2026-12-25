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
   * 이 문서가 `since`(시행일)부터 다른 문서로 합쳐진다. 그날부터 이 문서의 현행판은 그 문서의 현행판이다.
   * 지난 판은 `version` 을 주면 계속 열린다 — 주소와 과거 본문을 잃지 않으려고 문서를 지우지 않고 이렇게 넘긴다.
   */
  mergedInto?: { service: string; document: string; since: string };
}

interface ServiceDefinition {
  id: string;
  name: string;
  operator: string;
  url?: string;
  /**
   * `platform`(기본) 이면 통합 로그인이 서비스 첫 연결 때 마케팅 수신 동의를 묻고 기록한다.
   * `service` 는 그 서비스가 자기 화면에서 받는 경우다 — 여기서는 문서만 공개하고 묻지 않는다.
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

/** 여러 문서가 같이 쓰는 값(회사명·대표·주소·보호책임자·구제기관). `since` 부터 그 값이다 */
interface CommonEntry {
  since: string;
  values: Record<string, string>;
}

// 본문의 `{{company.name}}` 같은 자리. 값은 `legal/common.json` 에 있다
const COMMON_TOKEN = /\{\{([\w.]+)\}\}/g;

// `<시행일>.md` 가 한국어 원본, `<시행일>.<언어>.md` 는 번역본이다
const VERSION_FILE = /^(\d{4}-\d{2}-\d{2})(?:\.([a-z]{2}))?\.md$/;

/**
 * 약관·방침 원본 저장소. `legal/index.json` 이 서비스와 문서 목록이고,
 * 본문은 `legal/<서비스>/<문서>/<시행일>.md` 다. 파일 이름이 곧 판 번호다.
 *
 * 문서를 고칠 때는 기존 파일을 덮어쓰지 않고 새 시행일 파일을 추가한다 —
 * 덮어쓰면 «그때 시행되던 내용»을 잃는다(분쟁 때 가입 시점의 판을 내놓을 수 없다).
 * 시행일이 미래인 파일은 예고판으로 함께 공개되고 그날부터 현행이 된다.
 * 번역본(`<시행일>.en.md`)은 참고용이고, 판 번호는 한국어 원본 기준이다.
 */
@Injectable()
export class LegalDocumentsService implements OnModuleInit {
  private services: LoadedService[] = [];
  /** `since` 오름차순 */
  private common: CommonEntry[] = [];

  // 🔴 `public` 과 같은 규칙이다(app.module 의 ServeStaticModule) — 개발은 apps/api,
  //    운영 이미지는 /app 이 cwd 라 Dockerfile 이 legal 을 /app/legal 로 복사한다.
  private readonly root = join(process.cwd(), 'legal');

  async onModuleInit() {
    const common = JSON.parse(
      await readFile(join(this.root, 'common.json'), 'utf8'),
    ) as { history: CommonEntry[] };
    this.common = [...common.history].sort((a, b) => a.since.localeCompare(b.since));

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

    // 합쳐질 문서는 실제로 있어야 하고, 그 문서가 또 다른 곳으로 합쳐지면 안 된다(한 번에 끝나게)
    for (const service of this.services) {
      for (const doc of service.documents) {
        if (!doc.mergedInto) continue;
        const target = this.services
          .find((s) => s.id === doc.mergedInto!.service)
          ?.documents.find((d) => d.id === doc.mergedInto!.document);
        if (!target || target.mergedInto) {
          throw new Error(`합쳐질 문서가 올바르지 않습니다: ${service.id}/${doc.id}`);
        }
      }
    }

    // 본문이 가리키는 공통 값이 어느 시기에든 빠져 있으면 부팅에서 멈춘다 — `{{…}}` 가 그대로 나가면 안 된다
    for (const service of this.services) {
      for (const doc of service.documents) {
        for (const v of doc.versions) {
          for (const [, key] of v.markdown.matchAll(COMMON_TOKEN)) {
            const missing = this.common.find((entry) => !(key in entry.values));
            if (missing || this.common.length === 0) {
              throw new Error(
                `공통 값 ${key} 이 없습니다: ${service.id}/${doc.id}/${v.version}`,
              );
            }
          }
        }
      }
    }
  }

  /**
   * 공통 값을 채운 본문. 값이 바뀌어도 지난 판은 그 판이 현행이던 마지막 날의 값으로 남는다 —
   * 현행판·예고판은 오늘 값, 지난 판은 다음 판 시행 전날의 값이다.
   */
  private fillCommon(doc: LoadedDocument, version: string, markdown: string) {
    const today = this.today();
    const next = doc.versions.find((v) => v.version > version)?.version;
    const entry =
      (next && next <= today
        ? this.common.filter((e) => e.since < next)
        : this.common.filter((e) => e.since <= today)
      ).pop() ?? this.common[0];
    return markdown.replace(COMMON_TOKEN, (_, key: string) => entry.values[key]);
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

  /** 오늘 기준으로 이미 다른 문서로 합쳐졌으면 그 문서 */
  private mergedTarget(doc: LoadedDocument) {
    return doc.mergedInto && doc.mergedInto.since <= this.today() ? doc.mergedInto : null;
  }

  private summarize(doc: LoadedDocument) {
    const current = this.currentOf(doc);
    return {
      id: doc.id,
      title: doc.title,
      kind: doc.kind,
      // 합쳐질 예정이거나 이미 합쳐진 문서. `merged` 가 true 면 현행 본문은 그 문서다
      mergedInto: doc.mergedInto ?? null,
      merged: !!this.mergedTarget(doc),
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
    // 합쳐진 뒤의 현행판은 합쳐진 문서다 — 서비스는 자기 주소를 그대로 부르면 된다.
    // 응답의 `service`·`id` 가 실제 문서를 가리키므로 화면은 그 주소로 옮겨 갈 수 있다.
    const merged = this.mergedTarget(doc);
    if (merged && !version) {
      return this.get(merged.service, merged.document, undefined, locale);
    }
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
      // 번역본은 값을 그대로 적어 둔다(공통 값은 한국어 표기다)
      markdown:
        (locale && found.translations[locale]) ||
        this.fillCommon(doc, found.version, found.markdown),
    };
  }

  /** 동의 기록에 적을 현행 문서와 판. 다른 문서로 합쳐졌으면 실제로 보이는 그 문서다 */
  currentRef(serviceId: string, documentId: string) {
    const merged = this.mergedTarget(this.findDocument(serviceId, documentId).doc);
    const { service, doc } = merged
      ? this.findDocument(merged.service, merged.document)
      : this.findDocument(serviceId, documentId);
    return {
      service: service.id,
      document: doc.id,
      version: this.currentOf(doc).version,
      kind: doc.kind,
    };
  }

  /** 마케팅 수신 동의를 받는 서비스면 그 문구 */
  marketingOf(serviceId: string) {
    const service = this.services.find((s) => s.id === serviceId);
    return service?.marketing && service.consentAt !== 'service'
      ? { service: service.id, serviceName: service.name, ...service.marketing }
      : null;
  }
}
