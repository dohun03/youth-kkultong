import {
  normalizeCategoriesV1, normalizePolicyTitleV1, normalizeYouthConditionStatesV1,
  validateCategoriesV1, validateYouthConditionStatesV1,
} from '../../../src/modules/ingestion/normalization/policy-common-v1';
import type { CommonRegion, YouthConditionInput } from '../../../src/modules/ingestion/normalization/policy-common-v1';

const regions = new Map<string, CommonRegion>([
  ['11000', { code: '11000', name: '서울특별시', parentCode: null, isActive: true }],
  ['11110', { code: '11110', name: '종로구', parentCode: '11000', isActive: true }],
  ['41110', { code: '41110', name: '수원시', parentCode: null, isActive: true }],
  ['99999', { code: '99999', name: '폐지지역', parentCode: null, isActive: false }],
]);
const input: YouthConditionInput = { ageMin: 19, ageMax: 34, jobCodes: ['0013003'], schoolCodes: ['0049007'], regionCodes: ['11110'], texts: [] };

describe('이관과 수집 및 승인이 공유하는 공통 값 v1', () => {
  it.each([
    ['youthcenter', ' 참여･권리, 일자리,교육・직업훈련,일자리,미등록 ', ['EMPLOYMENT', 'EDUCATION', 'PARTICIPATION', 'OTHER']],
    ['youthcenter', '금융･복지･문화,복지문화', ['WELFARE']],
    ['gov24', '보건·의료,고용·창업,농림축산어업,생활안정', ['EMPLOYMENT', 'WELFARE', 'HEALTH', 'AGRICULTURE']],
    ['youthcenter', ' , ', []], ['gov24', null, []],
  ] as const)('%s의 원분류 %s를 중복 없는 표 순서로 변환', (source, raw, expected) => {
    expect(normalizeCategoriesV1(source, raw).categories).toEqual(expected);
  });
  it('미등록 분류 경고 근거와 빈 분류를 구분', () => {
    expect(normalizeCategoriesV1('gov24', '미등록,미등록')).toEqual({ categories: ['OTHER'], unknownCategories: ['미등록'] });
    for (const invalid of [['OTHER', 'EMPLOYMENT'], ['EMPLOYMENT', 'EMPLOYMENT'], ['INVALID']]) {
      expect(() => validateCategoriesV1(invalid)).toThrow();
    }
    expect(() => validateCategoriesV1(['EMPLOYMENT', 'OTHER'])).not.toThrow();
  });
  it('탐지 제목의 지역, 연도와 회차를 보존', () => {
    expect(normalizePolicyTitleV1('ＡＢＣ (서울) ２０２６년 – 2차!')).toBe('abc서울2026년2차');
    expect(normalizePolicyTitleV1(' ! ')).toBe('');
  });
  it.each([
    [{}, 'KNOWN'], [{ ageMin: 0, ageMax: 0 }, 'UNKNOWN'], [{ ageMin: 35, ageMax: 19 }, 'UNKNOWN'],
    [{ ageMin: null }, 'UNKNOWN'], [{ ageMax: 121 }, 'UNKNOWN'], [{ ageMax: 120 }, 'UNKNOWN'],
    [{ texts: ['만 18세 이상 34세 이하'] }, 'UNKNOWN'], [{ texts: ['만 19세~34세'] }, 'KNOWN'],
    [{ texts: ['연령 제한 없음'] }, 'UNKNOWN'], [{ texts: ['기준일에 만 19세~34세'] }, 'UNKNOWN'],
    [{ ageMin: 0, ageMax: 120, texts: ['연령 제한 없음'] }, 'UNRESTRICTED'],
    [{ ageMin: 0, ageMax: 120, texts: ['만 0세 이상 120세 이하'] }, 'KNOWN'],
  ])('연령 근거 %j의 상태는 %s', (changes, expected) => {
    expect(normalizeYouthConditionStatesV1({ ...input, ...changes }, regions).age).toBe(expected);
  });
  it.each([
    [{ jobCodes: ['0013010'], schoolCodes: ['0049010'] }, ['UNRESTRICTED', 'UNRESTRICTED']],
    [{ jobCodes: ['0013003', '미확인'], schoolCodes: null }, ['UNKNOWN', 'UNKNOWN']],
    [{ texts: ['취업 여부 무관', '학력 제한 없음'] }, ['UNKNOWN', 'UNKNOWN']],
    [{ jobCodes: ['0013010'], texts: ['재직자 제외'] }, ['UNKNOWN', 'KNOWN']],
    [{ schoolCodes: ['0049010'], texts: ['대졸만 신청 가능'] }, ['KNOWN', 'UNKNOWN']],
    [{ jobCodes: ['0013001'], texts: ['미취업자 제외'] }, ['KNOWN', 'KNOWN']],
    [{ texts: ['미취업자만 신청 가능', '대졸만 신청 가능'] }, ['KNOWN', 'KNOWN']],
    [{ texts: ['재직자만 신청 가능'] }, ['UNKNOWN', 'KNOWN']],
  ])('공식 취업과 학력 코드의 누락 및 본문 충돌 %j', (changes, expected) => {
    const states = normalizeYouthConditionStatesV1({ ...input, ...changes }, regions);
    expect([states.job, states.school]).toEqual(expected);
  });
  it.each([
    [{}, 'KNOWN'], [{ regionCodes: ['99999'] }, 'UNKNOWN'],
    [{ regionCodes: ['99999', '11110'] }, 'KNOWN'],
    [{ texts: ['서울특별시 거주 청년'] }, 'KNOWN'], [{ texts: ['수원시 거주 청년'] }, 'UNKNOWN'],
  ])('현행 지역 연결과 본문 충돌 %j', (changes, expected) => {
    expect(normalizeYouthConditionStatesV1({ ...input, ...changes }, regions).region).toBe(expected);
  });
  it('상태와 조건값의 불일치를 쓰기 전에 거부', () => {
    const states = normalizeYouthConditionStatesV1(input, regions);
    expect(() => validateYouthConditionStatesV1(input, states, regions)).not.toThrow();
    expect(() => validateYouthConditionStatesV1(input, { ...states, age: 'UNRESTRICTED' }, regions)).toThrow();
  });
});
