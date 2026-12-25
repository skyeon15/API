import { selectAll } from 'css-select';
import { textContent } from 'domutils';
import { parse } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';

/**
 * 가져온 HTML 에서 `$(선택자).text()` 로 글자를 뽑는다(`.attributes()` 는 속성 목록). cheerio 와 같은 파서 조합이고 쓰던 모양도 같다 —
 * cheerio(1.2.0)가 취약점이 있는 옛 파서에 묶여 있어 고쳐진 버전을 직접 쓴다.
 */
export function loadHtml(html: string) {
  const document = parse(html, { treeAdapter: adapter });
  return (selector: string) => ({
    text: () => textContent(selectAll(selector, document)),
    attributes: () =>
      selectAll(selector, document).map(
        (node) => (node as unknown as { attribs: Record<string, string> }).attribs,
      ),
  });
}
