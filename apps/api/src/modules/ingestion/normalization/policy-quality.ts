import type { QualityWarning } from '@youth-kkultong/shared';
import { commonTextV1 } from './policy-common-v1';

// 품질 경고에는 고정 코드, 검수용 안내 문구와 문제가 있는 원본 필드 경로를 함께 반환
const warningMessages = {
  APPLICATION_PERIOD_REVIEW: '신청기간을 원문에서 확인하세요.',
  CONFLICTING_VALUE: '출처 응답의 값이 서로 다릅니다.',
  INVALID_LINK: '올바른 링크 주소를 확인하세요.',
  INVALID_VALUE: '원본 값의 형식이나 범위를 확인하세요.',
  MISSING_VALUE: '표시에 필요한 원본 값이 비어 있습니다.',
  NO_LINK: '표시할 신청 또는 출처 링크가 없습니다.',
  UNMAPPED_CATEGORY: '공통 분야에 없는 원분류입니다.',
};
type WarningCode = QualityWarning['code'];

/** 같은 코드의 경고 경로를 합치고 코드와 필드 이름순으로 정렬 */
export function collectWarnings() {
  const warnByCode = new Map<WarningCode, Set<string>>();
  /** 같은 종류의 경고에 serviceDetail.지원대상처럼 엔드포인트 이름과 필드명을 묶어 중복 없이 기록 */
  const warn = (code: WarningCode, ...fields: string[]) => {
    const paths = warnByCode.get(code) ?? new Set<string>();
    for (const field of fields) paths.add(field);
    warnByCode.set(code, paths);
  };

  const sorted = (): QualityWarning[] => [...warnByCode.keys()].sort().map((code) => ({
    code, fields: [...warnByCode.get(code)!].sort(), message: warningMessages[code],
  }));
  return { warn, sorted };
}

/** 브라우저가 보정하거나 인증 정보가 포함된 주소를 거부하고 단일 절대 링크만 사용 */
export function httpUrl(raw: unknown): URL | null {
  const text = commonTextV1(raw);
  // 원문에서 제어문자를 막고, 정리한 문자열에는 프로토콜과 주소가 모두 있는지 검사
  if (!text || typeof raw !== 'string' || /[\p{Cc}]/u.test(raw)
    || !/^https?:\/\/[^/]/i.test(text) || /[\s\\<>"|`]/u.test(text) || /%(?![0-9a-f]{2})/i.test(text)) return null;
  try {
    const url = new URL(text);
    // 프로토콜 뒤부터 경로 앞까지가 호스트와 인증 정보가 올 수 있는 구간. 이 구간의 @ 표기 차단
    const authority = text.slice(text.indexOf('//') + 2).split(/[/?#]/, 1)[0];
    if (authority.includes('@') || !url.hostname) return null;
    // 일반 호스트는 점으로 구분한 이름 조각을 검사. 대괄호로 둘러싼 IPv6 주소는 URL 파서에서 검사
    const host = url.hostname.replace(/\.$/, '');
    if (!host.startsWith('[') && !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
    return url;
  } catch { return null; }
}
