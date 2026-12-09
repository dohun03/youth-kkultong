/** MVP4 최초 이관과 수집, 승인이 공유하는 고정 규칙. 규칙 변경은 새 버전 파일로 추가 */
export type PolicySource = 'youthcenter' | 'gov24';
export const COMMON_CATEGORIES_V1 = [
  'EMPLOYMENT', 'HOUSING', 'EDUCATION', 'WELFARE', 'CULTURE_ENVIRONMENT',
  'HEALTH', 'PARTICIPATION', 'ADMIN_SAFETY', 'AGRICULTURE', 'OTHER',
] as const;
export type CommonCategory = typeof COMMON_CATEGORIES_V1[number];
export type ConditionState = 'KNOWN' | 'UNRESTRICTED' | 'UNKNOWN';
export type ConditionStates = Record<'age' | 'job' | 'school' | 'region', ConditionState>;

/** 승인 컬럼 대체와 실시간 변환에서 함께 사용하는 조건 근거 */
export interface YouthConditionInput {
  ageMin: number | null;
  ageMax: number | null;
  jobCodes: readonly string[] | null;
  schoolCodes: readonly string[] | null;
  regionCodes: readonly string[] | null;
  texts: readonly string[];
}

/** 현행 지역과 직접 상위 관계를 한번 읽어 재사용하는 입력 */
export interface CommonRegion {
  code: string;
  name: string;
  parentCode: string | null;
  isActive: boolean;
}

const categoryMap: Record<PolicySource, Record<string, CommonCategory>> = {
  youthcenter: {
    일자리: 'EMPLOYMENT',
    주거: 'HOUSING',
    교육: 'EDUCATION',
    '교육·직업훈련': 'EDUCATION',
    복지문화: 'WELFARE',
    '복지·문화': 'WELFARE',
    '금융·복지·문화': 'WELFARE',
    참여권리: 'PARTICIPATION',
    '참여·권리': 'PARTICIPATION',
    '참여·기반': 'PARTICIPATION',
  },
  gov24: {
    '고용·창업': 'EMPLOYMENT',
    '주거·자립': 'HOUSING',
    '보육·교육': 'EDUCATION',
    생활안정: 'WELFARE',
    '보호·돌봄': 'WELFARE',
    '임신·출산': 'WELFARE',
    '문화·환경': 'CULTURE_ENVIRONMENT',
    '보건·의료': 'HEALTH',
    '행정·안전': 'ADMIN_SAFETY',
    농림축산어업: 'AGRICULTURE',
  },
};

/** 표시 문자열의 빈 값과 잘못된 자료형을 NULL로 정규화 */
export function commonTextV1(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

/** 출처의 원분류를 공통 분야로 변환하고 미등록 원분류를 경고용으로 반환 */
export function normalizeCategoriesV1(source: PolicySource, value: unknown): {
  categories: CommonCategory[]; unknownCategories: string[];
} {
  const names = (commonTextV1(value) ?? '').split(',').map((name) => name.trim().replace(/[･・]/g, '·')).filter(Boolean);
  const unknownCategories = [...new Set(names.filter((name) => !Object.hasOwn(categoryMap[source], name)))];
  const mapped = new Set(names.map((name) => Object.hasOwn(categoryMap[source], name) ? categoryMap[source][name] : 'OTHER'));
  return { categories: COMMON_CATEGORIES_V1.filter((code) => mapped.has(code)), unknownCategories };
}

/** 분야 쓰기의 허용값, 중복과 표 순서를 검사 */
export function validateCategoriesV1(categories: readonly string[]): void {
  const expected = COMMON_CATEGORIES_V1.filter((code) => categories.includes(code));
  if (expected.length !== categories.length || expected.some((code, index) => categories[index] !== code)) {
    throw new Error('공통 분야의 코드, 중복 또는 순서가 올바르지 않습니다.');
  }
}

/** 제목의 괄호 안 단어와 숫자를 보존하며 NFKC, 소문자, 문자와 숫자 순으로 정리 */
export function normalizePolicyTitleV1(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** 문자열 나이를 정수로 읽고 불완전한 입력은 확인 필요 근거로 유지 */
export function commonAgeV1(value: unknown): number | null {
  const text = commonTextV1(value);
  if (text === null || !/^[+-]?\d+$/.test(text)) return null;
  const age = Number(text);
  return Number.isSafeInteger(age) ? age : null;
}

/** 공식 코드의 앞자리 0과 미확인 토큰까지 보존 */
export function commonCodesV1(value: unknown): string[] | null {
  const text = commonTextV1(value);
  return text === null ? null : text.split(',').map((code) => code.trim());
}

/** 연령 구조화 값과 본문의 명시적 구간, 무제한과 예외를 대조 */
function ageState(input: YouthConditionInput): ConditionState {
  const { ageMin: min, ageMax: max } = input;
  if (min === null || max === null || !Number.isInteger(min) || !Number.isInteger(max)
    || min < 0 || max > 120 || min > max || (min === 0 && max === 0)) return 'UNKNOWN';
  const text = input.texts.join('\n');
  const ranges = [...text.matchAll(/만\s*(\d{1,3})\s*세?\s*(?:이상\s*|[~～〜-]\s*)(\d{1,3})\s*세(?:\s*이하)?/g)];
  const unrestricted = /(?:연령|나이)\s*(?:제한\s*없음|무관|제한이?\s*없)/.test(text);
  if (ranges.some((range) => Number(range[1]) !== min || Number(range[2]) !== max)
    || /(?:출생\s*(?:연도|년도)|\d{4}\s*년\s*생|기준일|연령\s*예외|나이\s*예외)/.test(text)) return 'UNKNOWN';
  if (unrestricted) return min === 0 && max === 120 && ranges.length === 0 ? 'UNRESTRICTED' : 'UNKNOWN';
  // 0과 120의 경계도 본문에서 같은 구간을 확인한 경우에만 사용
  if ((min === 0 || max === 120) && ranges.length === 0) return 'UNKNOWN';
  return 'KNOWN';
}

/** 공식 코드와 본문의 제한 없음, 필수, 제외 문구가 충돌하는지 검사 */
function codeState(codes: readonly string[] | null, kind: 'job' | 'school', texts: readonly string[]): ConditionState {
  if (!codes?.length) return 'UNKNOWN';
  // 이관 재현을 위해 공식 코드표의 최초 버전을 고정
  const prefix = kind === 'job' ? '0013' : '0049';
  const unrestrictedCode = `${prefix}010`;
  const valid = new Set(Array.from({ length: 10 }, (_, index) => `${prefix}${String(index + 1).padStart(3, '0')}`));
  const text = texts.join('\n');
  const unrestricted = kind === 'job'
    ? /(?:취업\s*(?:상태|여부)?|재직\s*여부)\s*(?:제한\s*없음|무관|관계\s*없)/.test(text)
    : /학력\s*(?:제한\s*없음|무관|관계\s*없)/.test(text);
  const labels = kind === 'job'
    ? ['재직자|취업자', '자영업자', '미취업자', '프리랜서', '일용근로자', '(?:예비)?창업자', '단기근로자', '영농종사자']
    : ['고졸\\s*미만', '고교\\s*재학', '고졸\\s*예정', '고교\\s*졸업|고졸(?!\\s*(?:미만|예정))', '대학\\s*재학', '대졸\\s*예정', '대학\\s*졸업|대졸(?!\\s*예정)', '석사|박사'];
  const requiredCodes: string[] = [];
  for (const [index, label] of labels.entries()) {
    const code = `${prefix}${String(index + 1).padStart(3, '0')}`;
    // '미취업자' 안의 '취업자'처럼 다른 공식 값을 잘못 읽지 않도록 단어 앞부분을 확인
    const term = `(?<![가-힣])(?:${label})`;
    if (new RegExp(`${term}.{0,15}(?:제외|불가)`).test(text)
      && (codes.includes(code) || codes.includes(unrestrictedCode))) return 'UNKNOWN';
    if (new RegExp(`${term}\\s*(?:만\\s*(?:신청|지원|가능)|필수|대상|에\\s*한해)`).test(text)) requiredCodes.push(code);
  }
  if (requiredCodes.length && codes.some((code) => !requiredCodes.includes(code))) return 'UNKNOWN';
  if (unrestricted && !codes.includes(unrestrictedCode)) return 'UNKNOWN';
  if (!codes.every((code) => valid.has(code))) return 'UNKNOWN';
  return codes.includes(unrestrictedCode) ? 'UNRESTRICTED' : 'KNOWN';
}

/** 현행 부모 연결을 확인하고 명시적인 거주지와 공식 코드의 상충을 검사 */
function regionState(input: YouthConditionInput, regions: ReadonlyMap<string, CommonRegion>): ConditionState {
  const validCodes = (input.regionCodes ?? []).filter((code) => {
    let current: string | null = code;
    const visited = new Set<string>();
    while (current !== null) {
      const region = regions.get(current);
      if (!region?.isActive || visited.has(current)) return false;
      visited.add(current);
      current = region.parentCode;
    }
    return true;
  });
  if (validCodes.length === 0) return 'UNKNOWN';
  const text = input.texts.join('\n');
  const mentioned = [...regions.values()].filter((region) => region.isActive
    && text.includes(`${region.name} 거주`));
  // 이름이 같은 지역은 하나로 추정하지 않고 가능한 관련 지역을 모두 비교
  for (const name of new Set(mentioned.map((region) => region.name))) {
    const related = mentioned.filter((region) => region.name === name).some((region) => validCodes.some((code) => {
      for (const [start, target] of [[code, region.code], [region.code, code]]) {
        let current: string | null = start;
        const visited = new Set<string>();
        while (current !== null && !visited.has(current)) {
          if (current === target) return true;
          visited.add(current);
          current = regions.get(current)?.parentCode ?? null;
        }
      }
      return false;
    }));
    if (!related) return 'UNKNOWN';
  }
  return 'KNOWN';
}

/** 사용자 입력과 무관하게 승인 근거의 판정 가능 상태를 계산 */
export function normalizeYouthConditionStatesV1(input: YouthConditionInput, regions: ReadonlyMap<string, CommonRegion>): ConditionStates {
  return { age: ageState(input), job: codeState(input.jobCodes, 'job', input.texts),
    school: codeState(input.schoolCodes, 'school', input.texts), region: regionState(input, regions) };
}

/** 저장할 조건 상태가 구조화 값에서 계산한 상태와 같은지 검사 */
export function validateYouthConditionStatesV1(input: YouthConditionInput, states: ConditionStates, regions: ReadonlyMap<string, CommonRegion>): void {
  const expected = normalizeYouthConditionStatesV1(input, regions);
  if (Object.keys(states).length !== 4 || Object.keys(expected).some((key) => states[key as keyof ConditionStates] !== expected[key as keyof ConditionStates])) {
    throw new Error('조건 상태와 승인 근거가 일치하지 않습니다.');
  }
}
