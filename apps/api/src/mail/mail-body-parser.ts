import { json } from 'express';
import type { NextFunction, Request, Response } from 'express';

const parse = json({ limit: '40mb' });

/**
 * 메일 발송은 첨부(base64)를 JSON 에 싣는다. 기본 한도(100kb)를 `/mail/send` 만 올린다.
 *
 * 🔴 `json()` 을 그대로 `app.use` 하면 안 된다. Nest 는 스택에 `jsonParser` 라는 이름의
 *    미들웨어가 이미 있으면 **기본 JSON 파서를 아예 붙이지 않는다** — 그러면 이 경로를 뺀
 *    모든 요청의 본문이 비어 온다. 이름이 다른 함수로 감싸야 기본 파서가 그대로 붙고,
 *    이 경로에서는 여기서 이미 읽은 본문을 기본 파서가 건너뛴다.
 */
export function mailBodyParser(req: Request, res: Response, next: NextFunction) {
  parse(req, res, next);
}
