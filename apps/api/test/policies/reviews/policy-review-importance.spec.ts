import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { JsonValue, ReviewClassification } from '@youth-kkultong/shared';
import { calculatePolicyReviewImportance, POLICY_REVIEW_FIELD_IMPORTANCE } from '../../../src/modules/policies/rules/reviews/policy-review-importance';
import { createYouthCenterPolicyContentHash } from '../../../src/modules/ingestion/sources/youth-center/youth-center-policy.hash';

/** 중요도 계산을 SPEC의 전체 매핑과 JSON 비교 및 보수적 경고 기준으로 검증 */
describe('검수 변경 중요도 (T3-01~06)', () => {
  it('정부24에서 목록 조회수만 제외하고 삭제와 미분류 필드를 구분한다', () => {
    const base = { serviceList: { 조회수: 1 }, serviceDetail: { 수정일시: '2026-10-30' }, supportConditions: {} };
    const target = { ...base, serviceList: { 조회수: 2 }, serviceDetail: {} };
    expect(calculatePolicyReviewImportance('CHANGED', base, target, 'gov24'))
      .toEqual({ importance: 'LOW', unclassifiedFields: [], classificationWarning: null });
    expect(calculatePolicyReviewImportance('CHANGED', target, {
      ...target, serviceList: { 서비스명: '지원' },
    }, 'gov24').importance).toBe('NORMAL');
    expect(calculatePolicyReviewImportance('CHANGED', target, {
      ...target, inqCnt: 0, serviceDetail: { 조회수: null }, supportConditions: { JA9999: 'Y' },
    }, 'gov24')).toEqual({ importance: 'HIGH', classificationWarning: null,
      unclassifiedFields: ['inqCnt', 'serviceDetail.조회수', 'supportConditions.JA9999'] });
  });

  it('SPEC의 60개 필드를 각각 한 번 정의하고 등급과 조회수 제외가 일치한다', () => {
    const spec = readFileSync(resolve(__dirname, '../../../../../docs/mvp-3/SPEC.md'), 'utf8');
    const section = spec.split('### 2.2 ')[1].split('### 2.3 ')[0];
    const rows = [...section.matchAll(/^\| `([^`]+)` \|[^\n]*?\| (HIGH|NORMAL|LOW|비교 제외) \|/gm)]
      .map(([, field, grade]) => [field, grade === '비교 제외' ? null : grade]);
    expect(rows).toHaveLength(60);
    expect(new Set(rows.map(([field]) => field)).size).toBe(60);
    expect(Object.keys(POLICY_REVIEW_FIELD_IMPORTANCE)).toHaveLength(60);
    expect(POLICY_REVIEW_FIELD_IMPORTANCE).toEqual(Object.fromEntries(rows));
    expect(Object.isFrozen(POLICY_REVIEW_FIELD_IMPORTANCE)).toBe(true);
  });

  it.each(Object.entries(POLICY_REVIEW_FIELD_IMPORTANCE))('%s 하나의 변경은 지정된 등급 또는 비교 제외로 처리한다', (field, grade) => {
    expect(calculatePolicyReviewImportance('CHANGED', { [field]: '이전' }, { [field]: '이후' })).toEqual({
      importance: grade ?? 'HIGH', unclassifiedFields: [],
      classificationWarning: grade === null ? 'INVALID_REVIEW_SNAPSHOT' : null,
    });
  });

  it.each([
    [{ plcyKywdNm: '키워드', lastMdfcnDt: '시각' }, 'LOW'],
    [{ plcyKywdNm: '키워드', plcyNm: '제목' }, 'NORMAL'],
    [{ plcySprtCn: '지원 내용', plcyNm: '제목', plcyKywdNm: '키워드' }, 'HIGH'],
    [{ plcyKywdNm: '키워드', plcyNm: '제목', plcySprtCn: '지원 내용' }, 'HIGH'],
  ] as const)('혼합 변경은 필드 순서와 무관하게 최고 등급 %s → %s를 반환한다', (target, importance) => {
    expect(calculatePolicyReviewImportance('CHANGED', {}, target)).toEqual({
      importance, unclassifiedFields: [], classificationWarning: null,
    });
  });

  it('지원 내용의 작은 오탈자 수정도 HIGH다', () => {
    expect(calculatePolicyReviewImportance('CHANGED', { plcySprtCn: '지원금 지굽' }, { plcySprtCn: '지원금 지급' }).importance).toBe('HIGH');
  });

  it.each<JsonValue | undefined>([undefined, null, [], '손상된 값', false, 0, {}])('NEW는 기준본이나 변경본의 값과 무관하게 분류 없이 반환한다: %j', (snapshot) => {
    expect(calculatePolicyReviewImportance('NEW', snapshot, snapshot)).toEqual({
      importance: null, unclassifiedFields: [], classificationWarning: null,
    });
  });

  it('미분류 필드의 추가, 삭제와 값 변경을 모두 모아 오름차순과 HIGH로 반환한다', () => {
    expect(calculatePolicyReviewImportance('CHANGED', {
      zDeleted: null, aChanged: '이전', plcySprtCn: '이전 내용',
    }, { mAdded: null, aChanged: '이후', plcySprtCn: '이후 내용' })).toEqual({
      importance: 'HIGH', unclassifiedFields: ['aChanged', 'mAdded', 'zDeleted'], classificationWarning: null,
    });
  });

  it('등록되지 않은 프로토타입 키와 숫자 키 및 한글 키도 일반 미분류로 처리한다', () => {
    const target = JSON.parse('{"toString":false,"constructor":null,"__proto__":{},"한글":1,"2":null,"10":null}');
    expect(calculatePolicyReviewImportance('CHANGED', {}, target)).toEqual({
      importance: 'HIGH', unclassifiedFields: ['10', '2', '__proto__', 'constructor', 'toString', '한글'], classificationWarning: null,
    });
  });

  it('미분류 필드가 양쪽에서 동일하면 분류 안내에 포함하지 않는다', () => {
    expect(calculatePolicyReviewImportance('CHANGED', { unknown: { a: 1 }, plcyKywdNm: '이전' }, {
      unknown: { a: 1 }, plcyKywdNm: '이후',
    })).toEqual({ importance: 'LOW', unclassifiedFields: [], classificationWarning: null });
  });

  it.each<[JsonValue, JsonValue]>([
    ['본문', ' 본문 '], ['본문', '본문\n'], [null, ''], ['0', 0], [0, false],
    [[1, 2], [2, 1]], [{ value: null }, {}], [{ inqCnt: 1 }, { inqCnt: 2 }],
  ])('공백, 배열과 중첩 값은 기존 비교를 거쳐 최상위 필드 등급을 따른다: %#', (before, after) => {
    expect(calculatePolicyReviewImportance('CHANGED', { plcyKywdNm: before }, { plcyKywdNm: after })).toEqual({
      importance: 'LOW', unclassifiedFields: [], classificationWarning: null,
    });
  });

  it.each<[Record<string, JsonValue>, Record<string, JsonValue>]>([
    [{}, { plcyKywdNm: null }],
    [{ plcyKywdNm: null }, {}],
    [{ plcyKywdNm: '이전' }, { plcyKywdNm: null }],
  ])('필드 누락과 명시적 NULL을 구분해 추가와 삭제도 분류한다: %#', (base, target) => {
    expect(calculatePolicyReviewImportance('CHANGED', base, target)).toEqual({
      importance: 'LOW', unclassifiedFields: [], classificationWarning: null,
    });
  });

  it('중첩 객체의 키 순서만 다르면 그 필드의 등급을 올리지 않는다', () => {
    expect(calculatePolicyReviewImportance('CHANGED', {
      plcySprtCn: { b: 2, a: [{ y: null, x: 1 }] }, lastMdfcnDt: '이전',
    }, { plcySprtCn: { a: [{ x: 1, y: null }], b: 2 }, lastMdfcnDt: '이후' })).toEqual({
      importance: 'LOW', unclassifiedFields: [], classificationWarning: null,
    });
  });

  it('조회수는 다른 변경의 등급과 미분류 목록에 영향을 주지 않는다', () => {
    const base = { plcyNo: 'test', plcyNm: '정책', inqCnt: '1', lastMdfcnDt: '이전' };
    const viewsOnly = { ...base, inqCnt: '99' };
    expect(createYouthCenterPolicyContentHash(base)).toBe(createYouthCenterPolicyContentHash(viewsOnly));
    expect(calculatePolicyReviewImportance('CHANGED', base, viewsOnly)).toEqual({
      importance: 'HIGH', unclassifiedFields: [], classificationWarning: 'INVALID_REVIEW_SNAPSHOT',
    });
    const modifiedAtOnly = { ...viewsOnly, lastMdfcnDt: '이후' };
    expect(createYouthCenterPolicyContentHash(base)).not.toBe(createYouthCenterPolicyContentHash(modifiedAtOnly));
    expect(calculatePolicyReviewImportance('CHANGED', base, modifiedAtOnly)).toEqual({
      importance: 'LOW', unclassifiedFields: [], classificationWarning: null,
    });
  });

  it.each<JsonValue | undefined>([undefined, null, [], [1], '', '손상', 0, 1, true, false])('CHANGED의 기준본 또는 변경본이 JSON 객체가 아니면 경고한다: %j', (invalid) => {
    const warning: ReviewClassification = {
      importance: 'HIGH', unclassifiedFields: [], classificationWarning: 'INVALID_REVIEW_SNAPSHOT',
    };
    expect(calculatePolicyReviewImportance('CHANGED', invalid, { plcyNm: '정책' })).toEqual(warning);
    expect(calculatePolicyReviewImportance('CHANGED', { plcyNm: '정책' }, invalid)).toEqual(warning);
  });

  it.each<[Record<string, JsonValue>, Record<string, JsonValue>]>([
    [{}, {}],
    [{ plcyNm: '같은 제목' }, { plcyNm: '같은 제목' }],
    [{ inqCnt: '1' }, {}],
    [{}, { inqCnt: null }],
  ])('CHANGED에 비교 가능한 차이가 없으면 HIGH와 스냅샷 경고를 반환한다: %#', (base, target) => {
    expect(calculatePolicyReviewImportance('CHANGED', base, target)).toEqual({
      importance: 'HIGH', unclassifiedFields: [], classificationWarning: 'INVALID_REVIEW_SNAPSHOT',
    });
  });

  it('동결된 스냅샷을 변경하지 않고 같은 입력은 독립적인 동일 결과를 반환한다', () => {
    const base = { plcySprtCn: [2, 1], z: null, a: null };
    const target = { plcySprtCn: [1, 2], z: '변경', a: '변경' };
    Object.freeze(base.plcySprtCn);
    Object.freeze(target.plcySprtCn);
    Object.freeze(base);
    Object.freeze(target);
    const before = JSON.stringify([base, target]);
    const first = calculatePolicyReviewImportance('CHANGED', base, target);
    const second = calculatePolicyReviewImportance('CHANGED', base, target);
    expect(first).toEqual({ importance: 'HIGH', unclassifiedFields: ['a', 'z'], classificationWarning: null });
    expect(second).toEqual(first);
    first.unclassifiedFields.push('호출자 변경');
    expect(second.unclassifiedFields).toEqual(['a', 'z']);
    expect(JSON.stringify([base, target])).toBe(before);
  });
});
