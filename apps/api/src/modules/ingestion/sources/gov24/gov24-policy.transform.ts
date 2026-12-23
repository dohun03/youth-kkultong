import { isValidCalendarDate } from '../../normalization/policy-calendar';
import { commonTextV1, normalizeCategoriesV1, normalizePolicyTitleV1 } from '../../normalization/policy-common-v1';
import type { ConditionStates } from '../../normalization/policy-common-v1';
import { createGov24PolicyContentHash } from './gov24-policy.hash';
import { gov24ConditionLabels, gov24TextFields } from './gov24-fields';
import { gov24Endpoints } from './gov24-page';
import type { Gov24RawPolicy, Gov24Row } from './gov24-page';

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
type WarningCode = keyof typeof warningMessages;
type ReportWarning = (code: WarningCode, ...fields: string[]) => void;
const periodTypes = new Set(['상시신청', '직접입력', '접수기관별상이', '기간설정']);
const explicitAgeRange = /만\s*(\d{1,3})\s*세\s*(?:이상\s*(?:만\s*)?(\d{1,3})\s*세\s*이하|[~～]\s*(?:만\s*)?(\d{1,3})\s*세)/gu;
const ageFields = ['supportConditions.JA0110', 'supportConditions.JA0111'];
const targetFields = ['serviceList.지원대상', 'serviceDetail.지원대상', 'serviceList.선정기준', 'serviceDetail.선정기준'];

/** 공백과 개행을 정리해 같은 문장의 표현 차이를 제외 */
function comparable(value: string): string {
  return value.replace(/\s+/gu, ' ');
}

/** 원본 자료형을 유지하고 유효 범위 안의 정수만 파생값으로 사용 */
function unsignedInteger(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : null;
}

/** 점이나 하이픈으로 구분된 실제 달력 날짜를 ISO 날짜로 변환 */
function calendarDate(value: string | null): string | null {
  // 2월 30일처럼 겉보기 형식이 맞아도 실제 달력에 없는 날짜는 제외
  const parts = /^(\d{4})([.-])(\d{2})\2(\d{2})$/.exec(value ?? '');
  if (!parts || !isValidCalendarDate(Number(parts[1]), Number(parts[3]), Number(parts[4]))) return null;
  return `${parts[1]}-${parts[3]}-${parts[4]}`;
}

/** 한국 현지 시각의 날짜와 시·분·초를 검사하고 원본과 같은 시간대를 유지 */
function localTimestamp(value: string | null): string | null {
  const parts = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value ?? '');
  if (!parts || !isValidCalendarDate(Number(parts[1]), Number(parts[2]), Number(parts[3]))
    || Number(parts[4]) > 23 || Number(parts[5]) > 59 || Number(parts[6]) > 59) return null;
  // 시간대 변환 없이 숫자 사이에 구분자만 넣어 원래 현지 시각 유지
  return `${parts[1]}-${parts[2]}-${parts[3]} ${parts[4]}:${parts[5]}:${parts[6]}`;
}

/** 브라우저가 보정하거나 인증 정보가 포함된 주소를 거부하고 단일 절대 링크만 사용 */
function httpUrl(raw: unknown): URL | null {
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

/** 신뢰할 수 있는 단일 연령 구간과 지원 대상·선정 문장을 대조 */
function decideAge(min: number | null, max: number | null, texts: string[]): ConditionStates['age'] {
  // 숫자 범위가 불완전하거나 양 끝의 순서가 올바르지 않으면 확인 필요로 처리
  if (min === null || max === null || min < 1 || max > 119 || min > max) return 'UNKNOWN';
  const text = texts.join('\n');
  // 출생연도, 기준일, 예외처럼 추가 해석이 필요한 표시가 있으면 숫자만으로 자격 판정 보류
  if (/(?:출생|태어난|기준일|기준으로|예외|별도|재량|연령\s*제한\s*없|나이\s*제한\s*없|\d{4}\s*[.년-]\s*\d|\d{4}\s*년)/u.test(text)) return 'UNKNOWN';
  // 본문에서 '만 19세 이상 34세 이하'와 '만 19세~34세'를 같은 범위 표기로 변환
  const ranges = [...new Set(texts)].flatMap((value) =>
    [...value.matchAll(explicitAgeRange)]);
  const bounds = new Set(ranges.map(([, start, end, alternativeEnd]) => `${Number(start)}-${Number(end ?? alternativeEnd)}`));
  // 인식한 문구를 걷어낸 뒤에도 나이 표현이 남아 있으면 자격 조건을 하나의 범위로 확정할 수 없어 보류
  const remaining = texts.join('\n').replace(explicitAgeRange, '');
  return bounds.size === 1 && bounds.has(`${min}-${max}`) && !/\d\s*세/u.test(remaining) ? 'KNOWN' : 'UNKNOWN';
}

/** 신청 유형을 한 번 해석해 선택 가능한 값과 기간 판정을 보류할 오류를 구분 */
function readPeriodType(value: unknown, field: string, warn: ReportWarning) {
  const code = commonTextV1(value);
  const invalid = value != null && (typeof value !== 'string' || (code !== null && !periodTypes.has(code)));
  if (invalid) warn('INVALID_VALUE', field);
  return { code: invalid ? null : code, invalid };
}

/** 목록 우선으로 신청기한을 읽고, 원문과 유형에서 계산할 수 있는 날짜와 상태만 반환 */
function readApplicationPeriod(list: Gov24Row, detail: Gov24Row, hasConflictingValues: boolean, warn: ReportWarning) {
  const periodRaw = commonTextV1(list['신청기한']) ?? commonTextV1(detail['신청기한']);
  const listType = readPeriodType(list['신청기한유형'], 'serviceList.신청기한유형', warn);
  const detailType = readPeriodType(detail['신청기한유형'], 'serviceDetail.신청기한유형', warn);
  const applicationPeriodCode = listType.code ?? detailType.code;
  // 원문 전체가 날짜 ~ 날짜인 경우에만 양 끝을 추출. '접수기관 별 상이'처럼 날짜가 확정되지 않은 값은 원문으로 표시
  const interval = /^(\d{4}(?:\.\d{2}\.\d{2}|-\d{2}-\d{2}))\s*~\s*(\d{4}(?:\.\d{2}\.\d{2}|-\d{2}-\d{2}))$/.exec(periodRaw ?? '');
  const start = calendarDate(interval?.[1] ?? null);
  const end = calendarDate(interval?.[2] ?? null);
  // 표시할 유형을 골랐더라도 반대편 원본에 잘못된 유형이나 충돌이 있으면 날짜 자동 판정 보류
  const periodConflict = hasConflictingValues || listType.invalid || detailType.invalid;
  const validInterval = !periodConflict && start !== null && end !== null && start <= end
    && (applicationPeriodCode === null || applicationPeriodCode === '기간설정' || applicationPeriodCode === '직접입력');
  // 어느 한쪽 원문이 명시적으로 마감을 알리면 상태는 마감 우선. 상시신청은 유형과 원문이 맞을 때만 적용
  const closed = [list['신청기한'], detail['신청기한']].some((value) =>
    /^(?:마감|신청마감|접수마감|신청종료|접수종료)$/.test(commonTextV1(value)?.replace(/\s+/gu, '') ?? ''));
  const always = !periodConflict && applicationPeriodCode === '상시신청'
    && (periodRaw === null || periodRaw.replace(/\s+/gu, '') === '상시신청');
  if (!closed && !always && !validInterval) {
    warn('APPLICATION_PERIOD_REVIEW', 'serviceList.신청기한', 'serviceDetail.신청기한',
      'serviceList.신청기한유형', 'serviceDetail.신청기한유형');
  }

  return {
    applicationPeriodRaw: periodRaw, applicationPeriodCode,
    applicationStartDate: validInterval ? start : null, applicationEndDate: validInterval ? end : null,
    explicitPeriodStatus: closed ? 'CLOSED' as const : always ? 'ALWAYS_OPEN' as const : null,
  };
}

/** 선택 필드가 문자열이 아닌 경우 원문을 유지하고 경고만 기록 */
function checkTextFields(raw: Gov24RawPolicy, warn: ReportWarning) {
  for (const endpoint of gov24Endpoints) {
    for (const field of gov24TextFields[endpoint]) {
      const value = raw[endpoint][field];
      if (value != null && typeof value !== 'string') warn('INVALID_VALUE', `${endpoint}.${field}`);
    }
  }
}

/** 지원조건 코드의 표시값을 보존하고 허용되지 않은 값이나 미등록 코드를 표시 */
function readConditionFlags(conditions: Gov24Row, warn: ReportWarning) {
  // JA 플래그는 코드 이름과 출처 값을 함께 보존. 나이 숫자 두 필드는 아래 나이 판정에서 별도 검사
  const conditionFlags = Object.entries(gov24ConditionLabels).map(([code, label]) => {
    const value = conditions[code];
    if (value != null && value !== 'Y') warn('INVALID_VALUE', `supportConditions.${code}`);
    return { code, label, value };
  });
  for (const code of Object.keys(conditions)) {
    if (code.startsWith('JA') && code !== 'JA0110' && code !== 'JA0111' && !Object.hasOwn(gov24ConditionLabels, code)) {
      warn('INVALID_VALUE', `supportConditions.${code}`);
    }
  }
  return conditionFlags;
}

/** 목록과 상세가 다른 필드를 모두 기록하고 나이와 신청기간 판정에 쓸 충돌 여부를 반환 */
function checkFieldConflicts(list: Gov24Row, detail: Gov24Row, warn: ReportWarning) {
  /** 목록과 상세 응답에 유효한 문자열이 모두 있을 때만 비교. 한쪽이 비어 있으면 다른 쪽을 대체값으로 사용 가능 */
  const check = (field: string): boolean => {
    const listText = commonTextV1(list[field]);
    const detailText = commonTextV1(detail[field]);
    if (listText === null || detailText === null) return false;
    // 신청기한은 날짜 사이의 공백이 달라도 같은 기한으로 처리
    const different = field === '신청기한'
      ? listText.replace(/\s+/gu, '') !== detailText.replace(/\s+/gu, '')
      : comparable(listText) !== comparable(detailText);
    if (different) warn('CONFLICTING_VALUE', `serviceList.${field}`, `serviceDetail.${field}`);
    return different;
  };

  check('서비스명');
  check('지원내용');
  check('소관기관명');
  // 앞 필드가 달라도 뒤 필드의 경고까지 수집하도록 각각 검사
  const targetConflict = check('지원대상');
  const selectionConflict = check('선정기준');
  const rawPeriodConflict = check('신청기한');
  const codePeriodConflict = check('신청기한유형');
  return {
    eligibility: targetConflict || selectionConflict,
    applicationPeriod: rawPeriodConflict || codePeriodConflict,
  };
}

/** 목록과 상세의 필드별 우선순위를 적용하고 누락된 필수 표시값을 확인 */
function readPolicyText(raw: Gov24RawPolicy, warn: ReportWarning) {
  const { serviceList: list, serviceDetail: detail, supportConditions: conditions } = raw;
  // 목록 제목의 존재는 페이지 검사에서 보장. 상세·지원조건 제목은 목록과 비교할 때 사용
  const title = commonTextV1(list['서비스명'])!;
  const detailTitle = commonTextV1(detail['서비스명']);
  const conditionsTitle = commonTextV1(conditions['서비스명']);
  if (!detailTitle) warn('MISSING_VALUE', 'serviceDetail.서비스명');
  if (conditionsTitle && comparable(title) !== comparable(conditionsTitle)) {
    warn('CONFLICTING_VALUE', 'serviceList.서비스명', 'supportConditions.서비스명');
  }

  const purpose = commonTextV1(detail['서비스목적']);
  // 소개는 목록 요약을 먼저 사용. 지원 대상·선정 기준·지원 내용은 구체적인 상세 값을 먼저 사용
  const description = commonTextV1(list['서비스목적요약']) ?? purpose;
  const targetText = commonTextV1(detail['지원대상']) ?? commonTextV1(list['지원대상']);
  const selectionCriteria = commonTextV1(detail['선정기준']) ?? commonTextV1(list['선정기준']);
  const benefitText = commonTextV1(detail['지원내용']) ?? commonTextV1(list['지원내용']);
  // 소개·지원 대상·지원 내용은 목록과 상세 응답에서 모두 값을 찾지 못했을 때 누락 경고
  if (!description) warn('MISSING_VALUE', 'serviceList.서비스목적요약', 'serviceDetail.서비스목적');
  if (!targetText) warn('MISSING_VALUE', 'serviceList.지원대상', 'serviceDetail.지원대상');
  if (!benefitText) warn('MISSING_VALUE', 'serviceList.지원내용', 'serviceDetail.지원내용');

  // 출처의 분야명과 검색용 공통 코드를 함께 반환. 공통표에 없는 분야는 관리자 검수 경고로 표시
  const category = commonTextV1(list['서비스분야']);
  const { categories, unknownCategories } = normalizeCategoriesV1('gov24', category);
  if (unknownCategories.length) warn('UNMAPPED_CATEGORY', 'serviceList.서비스분야');
  return {
    title, category, categories, description, targetText, selectionCriteria, benefitText,
    purpose: purpose && description && comparable(purpose) === comparable(description) ? null : purpose,
  };
}

/** 신청 주소와 원문 주소를 검증하고 같은 주소는 표시 목록에 한 번만 포함 */
function readLinks(list: Gov24Row, detail: Gov24Row, warn: ReportWarning) {
  const apply = httpUrl(detail['온라인신청사이트URL']);
  const reference = httpUrl(list['상세조회URL']);
  if (commonTextV1(detail['온라인신청사이트URL']) && !apply) warn('INVALID_LINK', 'serviceDetail.온라인신청사이트URL');
  if (commonTextV1(list['상세조회URL']) && !reference) warn('INVALID_LINK', 'serviceList.상세조회URL');
  if (!apply && !reference) warn('NO_LINK', 'serviceList.상세조회URL', 'serviceDetail.온라인신청사이트URL');
  const applyUrl = apply ? commonTextV1(detail['온라인신청사이트URL']) : null;
  const referenceUrl1 = reference ? commonTextV1(list['상세조회URL']) : null;
  const links = [
    ...(applyUrl ? [{ role: 'APPLICATION' as const, url: applyUrl }] : []),
    ...(referenceUrl1 && reference?.href !== apply?.href ? [{ role: 'SOURCE_DETAIL' as const, url: referenceUrl1 }] : []),
  ];
  return { applyUrl, referenceUrl1, referenceUrl2: null, links };
}

/** 목록의 등록·수정 시각을 검사하고 상세 수정일과 날짜 부분만 비교 */
function readSourceDates(list: Gov24Row, detail: Gov24Row, warn: ReportWarning) {
  const registered = commonTextV1(list['등록일시']);
  const modified = commonTextV1(list['수정일시']);
  const detailModified = commonTextV1(detail['수정일시']);
  const sourceRegisteredAt = localTimestamp(registered);
  const sourceModifiedAt = localTimestamp(modified);
  const detailModifiedDate = detailModified && /^\d{4}-\d{2}-\d{2}$/.test(detailModified) ? calendarDate(detailModified) : null;
  if (registered && !sourceRegisteredAt) warn('INVALID_VALUE', 'serviceList.등록일시');
  if (modified && !sourceModifiedAt) warn('INVALID_VALUE', 'serviceList.수정일시');
  if (detailModified && !detailModifiedDate) warn('INVALID_VALUE', 'serviceDetail.수정일시');
  if (sourceRegisteredAt && sourceModifiedAt && sourceRegisteredAt > sourceModifiedAt) {
    warn('CONFLICTING_VALUE', 'serviceList.등록일시', 'serviceList.수정일시');
  }
  if (sourceModifiedAt && detailModifiedDate && sourceModifiedAt.slice(0, 10) !== detailModifiedDate) {
    warn('CONFLICTING_VALUE', 'serviceList.수정일시', 'serviceDetail.수정일시');
  }
  return { sourceRegisteredAt, sourceModifiedAt, detailModifiedDate };
}

/** 지원조건의 숫자 범위와 자격 문구를 대조해 나이 판정과 경고를 결정 */
function readAgeConditions(
  conditions: Gov24Row,
  text: { targetText: string | null; selectionCriteria: string | null },
  hasConflictingText: boolean,
  warn: ReportWarning,
) {
  const { targetText, selectionCriteria } = text;
  const ageMin = unsignedInteger(conditions.JA0110, 120);
  const ageMax = unsignedInteger(conditions.JA0111, 120);
  if (ageMin === null && conditions.JA0110 != null) warn('INVALID_VALUE', ageFields[0]);
  if (ageMax === null && conditions.JA0111 != null) warn('INVALID_VALUE', ageFields[1]);
  if (ageMin !== null && ageMax !== null && ageMin > ageMax) warn('INVALID_VALUE', ...ageFields);
  const ageTexts = [targetText, selectionCriteria].filter((value): value is string => value !== null).map(comparable);
  const ageFromEvidence = decideAge(ageMin, ageMax, ageTexts);
  // 우선순위로 고른 본문이 숫자와 맞아도 목록과 상세의 자격 문구가 다르면 확인 필요로 표시
  const age = hasConflictingText ? 'UNKNOWN' : ageFromEvidence;
  // 자동 판정이 보류되어도 본문에서 읽은 나이 범위가 숫자 필드와 다르면 별도로 충돌 경고
  if (ageFromEvidence === 'UNKNOWN') {
    const ranges = ageTexts.join(' ').matchAll(explicitAgeRange);
    if (ageMin !== null && ageMax !== null && [...ranges].some(([, a, b, c]) =>
      Number(a) !== ageMin || Number(b ?? c) !== ageMax)) warn('CONFLICTING_VALUE', ...ageFields, ...targetFields);
  }
  // 취업·학력·지역은 정부24 응답에서 자동 판정할 근거가 없어 확인 필요로 전달
  const conditionStates: ConditionStates = { age, job: 'UNKNOWN', school: 'UNKNOWN', region: 'UNKNOWN' };
  return { ageMin, ageMax, conditionStates };
}

/** 구분자 ||로 이어진 사용자 구분과 지원 유형에서 공백 항목을 제외 */
function tokens(value: unknown) {
  return (commonTextV1(value) ?? '').split('||').map((token) => token.trim()).filter(Boolean);
}

/** 우선순위에 따라 공통 필드와 상세 표시 자료를 만들고 옵션 오류를 원문 경로로 반환 */
export function transformGov24CollectionPolicy(raw: Gov24RawPolicy) {
  const { serviceList: list, serviceDetail: detail, supportConditions: conditions } = raw;
  const warnByCode = new Map<WarningCode, Set<string>>();
  /** 같은 종류의 경고에 serviceDetail.지원대상처럼 엔드포인트 이름과 필드명을 묶어 중복 없이 기록 */
  const warn = (code: WarningCode, ...fields: string[]) => {
    const paths = warnByCode.get(code) ?? new Set<string>();
    for (const field of fields) paths.add(field);
    warnByCode.set(code, paths);
  };

  checkTextFields(raw, warn);
  const conditionFlags = readConditionFlags(conditions, warn);
  const conflicts = checkFieldConflicts(list, detail, warn);
  const text = readPolicyText(raw, warn);
  const { title, category, categories, description, targetText, benefitText, selectionCriteria, purpose } = text;
  const links = readLinks(list, detail, warn);
  const sourceDates = readSourceDates(list, detail, warn);
  const applicationPeriod = readApplicationPeriod(list, detail, conflicts.applicationPeriod, warn);
  const { ageMin, ageMax, conditionStates } = readAgeConditions(conditions, text, conflicts.eligibility, warn);
  const viewCount = unsignedInteger(list['조회수'], 2_147_483_647);
  if (viewCount === null && list['조회수'] != null) warn('INVALID_VALUE', 'serviceList.조회수');

  return {
    source: 'gov24' as const, externalId: list['서비스ID'] as string, title, normalizedTitle: normalizePolicyTitleV1(title),
    category, subcategory: null, categories, description, targetText, benefitText, selectionCriteria,
    purpose,
    // 지원 유형의 목록 순서를 유지하고 상세에만 있는 항목은 뒤에 추가하며 중복 제거
    audience: tokens(list['사용자구분']), supportTypes: [...new Set([...tokens(list['지원유형']), ...tokens(detail['지원유형'])])],
    applicationMethodCategory: commonTextV1(list['신청방법']),
    applicationMethod: commonTextV1(detail['신청방법']) ?? commonTextV1(list['신청방법']),
    ...links,
    agency: commonTextV1(list['소관기관명']) ?? commonTextV1(detail['소관기관명']),
    agencyType: commonTextV1(list['소관기관유형']), agencyCode: commonTextV1(list['소관기관코드']),
    department: commonTextV1(list['부서명']), contact: commonTextV1(detail['문의처']) ?? commonTextV1(list['전화문의']),
    receptionAgency: commonTextV1(detail['접수기관명']) ?? commonTextV1(list['접수기관']),
    documents: commonTextV1(detail['구비서류']), officialDocuments: commonTextV1(detail['공무원확인구비서류']),
    identityDocuments: commonTextV1(detail['본인확인필요구비서류']),
    legislation: commonTextV1(detail['법령']), ordinances: commonTextV1(detail['자치법규']), administrativeRules: commonTextV1(detail['행정규칙']),
    ...sourceDates,
    ...applicationPeriod,
    ageMin, ageMax, jobCodes: null, schoolCodes: null, regionCodes: null, extraQualification: null, participationRestriction: null,
    conditionStates, conditionFlags,
    // 동일한 원본을 다시 검수해도 경고를 같은 순서로 볼 수 있도록 코드와 필드 경로를 정렬
    warnings: [...warnByCode.keys()].sort().map((code) => ({
      code, fields: [...warnByCode.get(code)!].sort(), message: warningMessages[code],
    })),
    viewCount, rawJson: raw, contentHash: createGov24PolicyContentHash(raw),
  };
}
