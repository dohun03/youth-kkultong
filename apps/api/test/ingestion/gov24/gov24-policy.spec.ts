import { gov24ConditionLabels, gov24TextFields } from '../../../src/modules/ingestion/sources/gov24/gov24-fields';
import { transformGov24CollectionPolicy } from '../../../src/modules/ingestion/sources/gov24/gov24-policy.transform';
import { createGov24PolicyContentHash } from '../../../src/modules/ingestion/sources/gov24/gov24-policy.hash';
import type { Gov24RawPolicy } from '../../../src/modules/ingestion/sources/gov24/gov24-page';

const sourceFields = { 서비스ID: '000Ab', 서비스명: ' 청년 지원 사업 ' };

/** 원문 우선순위와 안전한 조건의 기준 정책 */
function input(): Gov24RawPolicy {
  return {
    serviceList: {
      ...sourceFields, 서비스목적요약: ' 요약 ', 서비스분야: '고용·창업', 사용자구분: '개인 || 가구',
      지원대상: ' 만 19세 이상 24세 이하 ', 선정기준: '접수 순서', 지원내용: ' 목록 지원 ',
      지원유형: '현금 || 서비스 || 현금', 신청기한: ' 2028.02.29 ~ 2028-03-04 ', 신청기한유형: '기간설정',
      신청방법: '온라인', 상세조회URL: 'https://www.gov.kr/policy/000Ab', 소관기관명: '목록 기관',
      소관기관유형: '중앙', 소관기관코드: '00123', 부서명: '복지부서', 전화문의: '목록 연락처', 접수기관: '목록 접수처',
      등록일시: '20270228132625', 수정일시: '20280304010203', 조회수: 5,
    },
    serviceDetail: {
      ...sourceFields, 서비스목적: '별도 목적', 지원대상: '만 19세\n이상 24세 이하', 선정기준: '접수 순서',
      지원내용: ' 상세 지원 ', 지원유형: '현금 || 상담', 신청방법: '상세 절차', 온라인신청사이트URL: 'https://apply.example.org/form',
      접수기관명: '상세 접수처', 문의처: '상세 연락처', 소관기관명: '상세 기관', 구비서류: '신청서',
      공무원확인구비서류: '등본', 본인확인필요구비서류: '신분증', 법령: '법령명', 자치법규: '조례명',
      행정규칙: '훈령명', 수정일시: '2028-03-04',
    },
    supportConditions: { ...sourceFields, JA0110: 19, JA0111: 24, JA0326: 'Y', JA0327: null },
  };
}

it('93개 원본 필드의 범위를 지키고 공통 필드, 상세 표시값, 원문을 분리한다', () => {
  const raw = input();
  expect([gov24TextFields.serviceList.length + 2, gov24TextFields.serviceDetail.length + 1,
    gov24TextFields.supportConditions.length + 3 + Object.keys(gov24ConditionLabels).length]).toEqual([22, 21, 50]);
  const policy = transformGov24CollectionPolicy(raw);
  expect(policy).toMatchObject({
    rawJson: raw, externalId: '000Ab', title: '청년 지원 사업', normalizedTitle: '청년지원사업',
    description: '요약', purpose: '별도 목적', category: '고용·창업', categories: ['EMPLOYMENT'], subcategory: null,
    targetText: '만 19세\n이상 24세 이하', selectionCriteria: '접수 순서', benefitText: '상세 지원',
    audience: ['개인', '가구'], supportTypes: ['현금', '서비스', '상담'], applicationMethodCategory: '온라인', applicationMethod: '상세 절차',
    agency: '목록 기관', agencyType: '중앙', agencyCode: '00123', department: '복지부서', contact: '상세 연락처', receptionAgency: '상세 접수처',
    documents: '신청서', officialDocuments: '등본', identityDocuments: '신분증', legislation: '법령명', ordinances: '조례명', administrativeRules: '훈령명',
    ageMin: 19, ageMax: 24, jobCodes: null, schoolCodes: null, regionCodes: null, extraQualification: null, participationRestriction: null,
    sourceRegisteredAt: '2027-02-28 13:26:25', sourceModifiedAt: '2028-03-04 01:02:03', detailModifiedDate: '2028-03-04',
    viewCount: 5, conditionStates: { age: 'KNOWN', job: 'UNKNOWN', school: 'UNKNOWN', region: 'UNKNOWN' },
    applicationPeriodCode: '기간설정', applicationStartDate: '2028-02-29', applicationEndDate: '2028-03-04',
    applyUrl: 'https://apply.example.org/form', referenceUrl1: 'https://www.gov.kr/policy/000Ab', referenceUrl2: null,
  });
  expect(policy.rawJson).toBe(raw);
  expect(policy.conditionFlags).toHaveLength(46);
  expect(policy.conditionFlags).toContainEqual({ code: 'JA0326', label: '근로자·직장인', value: 'Y' });
  expect(policy.conditionFlags).toContainEqual({ code: 'JA0327', label: '구직자·실업자', value: null });
});

it('옵션 자료형 오류와 선택값 부재 시 유효한 대체값과 원문 경고를 낸다', () => {
  const raw = input();
  Object.assign(raw.serviceList, { 서비스목적요약: false, 서비스분야: '새 분야', 등록일시: '20270229132625' });
  Object.assign(raw.serviceDetail, { 지원대상: 42, 지원내용: ' ', 선정기준: null, 문의처: [], 접수기관명: null, 수정일시: '2028-03-05' });
  Object.assign(raw.supportConditions, { JA0110: '19', JA0111: 200, JA0326: true, JA9999: 'Y' });
  expect(transformGov24CollectionPolicy(raw)).toMatchObject({
    description: '별도 목적', purpose: null, categories: ['OTHER'], benefitText: '목록 지원',
    targetText: '만 19세 이상 24세 이하', selectionCriteria: '접수 순서', contact: '목록 연락처', receptionAgency: '목록 접수처',
    conditionStates: { age: 'UNKNOWN' }, ageMin: null, ageMax: null, sourceRegisteredAt: null,
    warnings: expect.arrayContaining([
      expect.objectContaining({ code: 'INVALID_VALUE', fields: expect.arrayContaining([
        'serviceList.서비스목적요약', 'serviceDetail.지원대상', 'serviceList.등록일시',
        'supportConditions.JA0110', 'supportConditions.JA0111', 'supportConditions.JA0326', 'supportConditions.JA9999',
      ]) }),
      expect.objectContaining({ code: 'UNMAPPED_CATEGORY', fields: ['serviceList.서비스분야'] }),
      expect.objectContaining({ code: 'CONFLICTING_VALUE', fields: expect.arrayContaining(['serviceList.수정일시', 'serviceDetail.수정일시']) }),
    ]),
  });
});

it.each([
  'javascript:alert(1)', 'example.com/form', 'https:///example.com', 'https://alice:secret@example.com',
  'https://@example.com', 'https://example.com\n', 'https://example.com/path https://example.org',
  'https://example.com/%ZZ', 'https://exa_mple.com', 'https://example.com\\@other.org',
])('안전하지 않은 신청 주소에는 링크를 만들지 않는다: %j', (url) => {
  const raw = input();
  raw.serviceDetail['온라인신청사이트URL'] = url;
  const policy = transformGov24CollectionPolicy(raw);
  expect(policy.applyUrl).toBeNull();
  expect(policy.links).toEqual([{ role: 'SOURCE_DETAIL', url: raw.serviceList['상세조회URL'] }]);
  expect(policy.warnings).toContainEqual(expect.objectContaining({
    code: 'INVALID_LINK', fields: ['serviceDetail.온라인신청사이트URL'],
  }));
});

it('같은 주소의 중복 버튼은 신청 역할을 우선하고 출처 주소는 원분류와 함께 남긴다', () => {
  const raw = input();
  raw.serviceDetail['온라인신청사이트URL'] = 'HTTPS://WWW.GOV.KR:443/policy/000Ab';
  const policy = transformGov24CollectionPolicy(raw);
  expect(policy.links).toEqual([{ role: 'APPLICATION', url: raw.serviceDetail['온라인신청사이트URL'] }]);
  expect(policy.referenceUrl1).toBe(raw.serviceList['상세조회URL']);
});

it.each([
  ['기간설정', '2027.02.29~2027.03.04', null],
  ['기간설정', '2027.03.10~2027.03.04', null],
  ['직접입력', '2028.02.29~2028.03.04 및 추가접수', null],
  ['미등록', '2028.02.29~2028.03.04', null],
  ['상시신청', '2028.02.29~2028.03.04', null],
  ['상시신청', '상시 신청', 'ALWAYS_OPEN'],
  ['접수기관별상이', '접수 마감', 'CLOSED'],
])('유형과 원문을 함께 확인한다: %s / %s', (type, period, status) => {
  const raw = input();
  Object.assign(raw.serviceList, { 신청기한유형: type, 신청기한: period });
  expect(transformGov24CollectionPolicy(raw)).toMatchObject({
    applicationPeriodRaw: period, applicationStartDate: null, applicationEndDate: null, explicitPeriodStatus: status,
  });
});

it('목록과 상세 기간 상충은 단일 구간을 적용하지 않고 명시적인 마감 문구를 우선한다', () => {
  const raw = input();
  raw.serviceDetail['신청기한'] = '신청 마감';
  const policy = transformGov24CollectionPolicy(raw);
  expect(policy.applicationStartDate).toBeNull();
  expect(policy.explicitPeriodStatus).toBe('CLOSED');
  expect(policy.warnings).toContainEqual(expect.objectContaining({ code: 'CONFLICTING_VALUE' }));
});

it.each([
  [15, 70, '만 15세 이상 69세 이하'],
  [0, 0, '만 0세~0세'],
  [19, 24, '만 19세~24세이나 군 복무 예외 적용'],
  [19, 24, '만 19세~24세 또는 60세 이상'],
])('구조화 나이와 본문이 다르거나 불확실하면 확인 필요로 둔다', (min, max, target) => {
  const raw = input();
  raw.serviceList['지원대상'] = target;
  raw.serviceDetail['지원대상'] = target;
  Object.assign(raw.supportConditions, { JA0110: min, JA0111: max });
  expect(transformGov24CollectionPolicy(raw)).toMatchObject({ ageMin: min, ageMax: max, conditionStates: { age: 'UNKNOWN' } });
});

it('목록의 조회수와 키 순서만 해시에서 제외하고 출처별 옵션의 변화는 구분한다', () => {
  const raw = input();
  const hash = createGov24PolicyContentHash(raw);
  for (const [group, key] of [
    ['serviceList', '등록일시'], ['serviceDetail', '지원내용'], ['supportConditions', 'JA0327'],
  ] as const) {
    const changed = structuredClone(raw);
    changed[group][key] = '';
    expect(createGov24PolicyContentHash(changed)).not.toBe(hash);
    changed[group][key] = 0;
    expect(createGov24PolicyContentHash(changed)).not.toBe(hash);
    delete changed[group][key];
    expect(createGov24PolicyContentHash(changed)).not.toBe(hash);
  }
  const changed = structuredClone(raw);
  changed.serviceList = Object.fromEntries(Object.entries(changed.serviceList).reverse());
  changed.serviceList['조회수'] = 200;
  expect(createGov24PolicyContentHash(changed)).toBe(hash);
  changed.serviceDetail['조회수'] = 200;
  expect(createGov24PolicyContentHash(changed)).not.toBe(hash);
});

it('정부24 원본의 해시 오류는 수집 단계와 원본 필드를 표시한다', () => {
  const raw = input();
  raw.serviceDetail['지원내용'] = Number.POSITIVE_INFINITY;

  expect(() => createGov24PolicyContentHash(raw)).toThrow(expect.objectContaining({
    message: '수집 중 정책 해시 계산에 실패했습니다 (INVALID_JSON_VALUE).',
    stage: 'HASH', reason: 'INVALID_JSON_VALUE', field: 'serviceDetail.지원내용',
  }));
});
