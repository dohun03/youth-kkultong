import { duplicateProfileV1, pairEvidenceV1, policyLinkV1 } from '../src/modules/policies/rules/collection/duplicate-evidence-v1';
import { normalizePolicyTitleV1 } from '../src/modules/ingestion/normalization/policy-common-v1';

const oldUrl = 'https://www.gov.kr/portal/rcvfvrSvc/dtlEx/A01';
const newUrl = 'https://plus.gov.kr/portal/benefitV2/benefitTotalSrvcList/benefitSrvcDtl';
const profile = (source: string, title: string, agency = '', benefit = '') => duplicateProfileV1({
  source, externalId: 'A01', title, normalizedTitle: normalizePolicyTitleV1(title),
  rawJson: source === 'gov24' ? { serviceList: { 소관기관명: agency }, serviceDetail: { 지원내용: benefit } }
    : { operInstCdNm: agency, plcySprtCn: benefit },
});

describe('정책별 URL의 식별자와 정규화', () => {
  it('스킴과 대소문자를 가진 ID는 보존하고 기본 포트, 쿼리 순서, fragment를 정리한다', () => {
    expect(policyLinkV1('HTTPS://WWW.GOV.KR:443/portal/rcvfvrSvc/dtlEx/A01?b=1&a=2#x'))
      .toEqual({ id: 'A01', url: oldUrl + '?a=2&b=1' });
    expect(policyLinkV1(newUrl + '?svcId=a01')?.id).toBe('a01');
    expect(policyLinkV1(oldUrl.replace('https:', 'http:'))?.url).toBe(oldUrl.replace('https:', 'http:'));
  });

  it.each([oldUrl + '?svcId=A02', oldUrl + '?svcId=A01&svcId=A01', newUrl + '?svcId=A01&svcId=A02',
    newUrl, newUrl + '?svcId=', oldUrl.replace('www.', 'plus.'), oldUrl.replace('.kr/', '.kr.invalid/'),
    oldUrl.replace('.kr/', '.kr:8080/'), oldUrl.replace('A01', '../dtlEx/A01'),
    'https://www.work24.go.kr', 'https://gg24.gg.go.kr', 'https://www.gov.kr', oldUrl + '/other',
  ])('공용·상충·허용 범위 밖의 주소를 제외한다 (%s)', (url) => {
    expect(policyLinkV1(url)).toBeNull();
  });
});

describe('제목 점수와 기관·지원내용 보조 증거', () => {
  const codes = (source: string, score: number, agency: string, benefit: string) =>
    pairEvidenceV1(profile('youthcenter', 'Ａ 정책', '지원 기관', benefit), profile(source, 'B 정책', agency, benefit),
      score, true, new Set(), new Set()).codes;
  it.each([
    ['gov24', 0.70, '', '', true], ['gov24', 0.699, '', '', false],
    ['gov24', 0.50, '지원기관', '', true], ['gov24', 0.499, '지원기관', '', false],
    ['youthcenter', 0.80, '지원기관', '', true], ['youthcenter', 0.799, '지원기관', '', false],
    ['youthcenter', 0.9, '', '가'.repeat(19), false], ['youthcenter', 0.80, '', '가'.repeat(20), true],
  ] as const)('%s 제목 %s의 보조 증거를 반영한다', (source, score, agency, benefit, accepted) => {
    expect(codes(source, score, agency, benefit).includes('TITLE_SIMILAR')).toBe(accepted);
  });
  it('비어 있는 제목이나 증거 없는 내부 동명은 제외하고 괄호 속 회차를 보존한다', () => {
    expect(profile('youthcenter', 'Ａ 정책(２차)').normalizedTitle).toBe('a정책2차');
    for (const title of ['...', '정책']) {
      const row = profile('gov24', title);
      expect(pairEvidenceV1(row, row, 1, true, new Set(), new Set()).codes).toEqual([]);
    }
  });
});
