import { commonTextV1, normalizePolicyTitleV1 } from '../../../ingestion/normalization/policy-common-v1';
import { hashPolicyContent } from '../../../ingestion/normalization/policy-content-hash';
import type { SourcePolicy } from '../../entities/source-policy.entity';

type Original = Pick<SourcePolicy, 'source' | 'externalId' | 'title' | 'normalizedTitle' | 'rawJson'>;
export const duplicateRuleVersion = 1;

/** 정부24의 두 상세 주소만 허용하고 서비스 식별자와 정규 URL을 함께 추출 */
export function policyLinkV1(raw: unknown) {
  const text = commonTextV1(raw);
  if (!text || !/^https?:\/\/(?:www|plus)\.gov\.kr(?::\d+)?\//i.test(text)
    || /[\s\\<>"\p{Cc}]/u.test(text) || /%(?![\da-f]{2})/i.test(text)
    || /\/(?:\.|%2e){1,2}(?:\/|[?#]|$)/i.test(text)) return null;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.port) return null;
  const ids = url.searchParams.getAll('svcId');
  if (ids.length > 1) return null;
  let id: string | undefined;
  if (url.hostname === 'www.gov.kr') {
    id = /^\/portal\/rcvfvrSvc\/dtlEx\/([A-Za-z0-9]{1,64})$/.exec(url.pathname)?.[1];
    if (ids.length && ids[0] !== id) return null;
  } else if (url.pathname === '/portal/benefitV2/benefitTotalSrvcList/benefitSrvcDtl') {
    id = ids[0];
  }
  if (!id || !/^[A-Za-z0-9]{1,64}$/.test(id)) return null;
  url.hash = '';
  url.searchParams.sort();
  return { id, url: url.href };
}

const youthQualifications = ['sprtTrgtAgeLmtYn', 'sprtTrgtMinAge', 'sprtTrgtMaxAge', 'jobCd', 'schoolCd',
  'plcyMajorCd', 'mrgSttsCd', 'sbizCd', 'earnCndSeCd', 'earnMinAmt', 'earnMaxAmt', 'earnEtcCn',
  'addAplyQlfcCndCn', 'ptcpPrpTrgtCn', 'zipCd'];

/** 원본 중 탐지와 재검수에 필요한 값만 추출. 수집 시각과 조회수가 바뀌어도 같은 지문을 유지 */
export function duplicateProfileV1(original: Original, activeRegions?: ReadonlySet<string>) {
  const { rawJson: raw, source, externalId, normalizedTitle } = original;
  const youth = source === 'youthcenter';
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const list = object(raw.serviceList);
  const detail = object(raw.serviceDetail);
  const conditions = object(raw.supportConditions);
  const text = (value: unknown) => commonTextV1(value)?.normalize('NFKC').replace(/\s+/gu, ' ') ?? '';
  const agency = normalizePolicyTitleV1(youth ? text(raw.sprvsnInstCdNm) || text(raw.operInstCdNm)
    : text(list.소관기관명) || text(detail.소관기관명));
  const benefit = youth ? text(raw.plcySprtCn) : text(detail.지원내용) || text(list.지원내용);
  const target = youth ? text(raw.addAplyQlfcCndCn) : text(detail.지원대상) || text(list.지원대상);
  const period = youth ? text(raw.aplyYmd) : text(list.신청기한) || text(detail.신청기한);
  const regionCodes = youth ? text(raw.zipCd).split(',').map((code) => code.trim()) : [];
  const region = regionCodes.length && regionCodes.every((code) => activeRegions?.has(code))
    ? [...new Set(regionCodes)].sort().join(',') : '';
  const age = (youth ? [raw.sprtTrgtMinAge, raw.sprtTrgtMaxAge] : [conditions.JA0110, conditions.JA0111])
    .map((n) => n == null ? '' : String(n).trim());
  const years = (original.title.normalize('NFKC').match(/(?:19|20)\d{2}년?|\d+\s*(?:회차|차|기)/gu) ?? []).join(' ');
  const urls = youth ? [raw.aplyUrlAddr, raw.refUrlAddr1, raw.refUrlAddr2] : [detail.온라인신청사이트URL, list.상세조회URL];
  const links = urls.map(policyLinkV1).filter((link) => link !== null);
  const qualifications = youth ? youthQualifications.map((k) => raw[k] ?? null)
    : [list.사용자구분, list.지원대상, detail.지원대상, list.선정기준, detail.선정기준,
      Object.fromEntries(Object.entries(conditions).filter(([key]) => key.startsWith('JA')))].map((v) => v ?? null);
  const periodFields = youth ? [raw.aplyPrdSeCd, raw.bizPrdBgngYmd, raw.bizPrdEndYmd, raw.bizPrdSeCd, raw.bizPrdEtcCn]
    : [list.신청기한유형, detail.신청기한유형, list.신청기한, detail.신청기한];
  const hash = hashPolicyContent({
    version: duplicateRuleVersion, title: original.title, agency, benefit, target, qualifications, period,
    periodFields: periodFields.map((v) => v ?? null), urls: urls.map((v) => policyLinkV1(v)?.url ?? text(v)),
  }, externalId);
  return { source, externalId, normalizedTitle, agency, benefit, target, period, region,
    age: age.every(Boolean) ? age.join('~') : '', years, links, hash };
}

type Profile = ReturnType<typeof duplicateProfileV1>;
/** 실제 대상 ID가 있는 링크와 제목 점수를 독립적으로 평가해 해당 쌍의 근거를 합산 */
export function pairEvidenceV1(left: Profile, right: Profile, titleScore: number, eligible: boolean,
  targetIds: ReadonlySet<string>, ambiguousUrls: ReadonlySet<string>) {
  const compare = (a: string, b: string) => !a || !b ? 'UNKNOWN' : a === b ? 'MATCH' : 'DIFFERENT';
  const comparison = {
    agency: compare(left.agency, right.agency), benefit: compare(left.benefit, right.benefit),
    age: compare(left.age, right.age), target: compare(left.target, right.target), region: compare(left.region, right.region),
    period: compare(left.period, right.period), yearRound: compare(left.years, right.years),
  };
  const cross = left.source !== right.source;
  const youth = left.source === 'youthcenter' ? left : right;
  const gov = youth === left ? right : left;
  const codes: string[] = [];
  if (eligible) {
    if (cross && youth.links.some((link) => link.id === gov.externalId)) codes.push('CROSS_SOURCE_ID');
    if (left.links.some((a) => targetIds.has(a.id) && !ambiguousUrls.has(a.url)
      && right.links.some((b) => a.url === b.url))) codes.push('POLICY_URL');
    const support = comparison.agency === 'MATCH' || (comparison.benefit === 'MATCH' && [...left.benefit].length >= 20);
    if (left.normalizedTitle && left.normalizedTitle === right.normalizedTitle && (cross || support || codes.length)) {
      codes.push('EXACT_TITLE');
    }
    if (left.normalizedTitle && right.normalizedTitle && (cross
      ? titleScore >= 0.70 || (titleScore >= 0.50 && support) : titleScore >= 0.80 && support)) codes.push('TITLE_SIMILAR');
  }
  return { ruleVersion: duplicateRuleVersion, codes, titleScore, leftHash: left.hash, rightHash: right.hash, comparison };
}
