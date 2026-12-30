import type { PolicySnapshot, QualityWarning } from '@youth-kkultong/shared';
import { IngestionError } from '../../../ingestion/errors/ingestion-error';
import type { CommonRegion } from '../../../ingestion/normalization/policy-common-v1';
import { collectWarnings, httpUrl } from '../../../ingestion/normalization/policy-quality';
import { isGov24Snapshot } from '../../../ingestion/sources/gov24/gov24-policy.hash';
import { transformGov24CollectionPolicy } from '../../../ingestion/sources/gov24/gov24-policy.transform';
import { transformYouthCenterCollectionPolicy } from '../../../ingestion/sources/youth-center/youth-center-policy.transform';

type Raw = PolicySnapshot['raw'];
type Identity = { source: string; externalId: string };
type YouthPolicy = ReturnType<typeof transformYouthCenterCollectionPolicy>;

/** 저장된 원문에서 출처별 필수 구조나 정책 식별자가 잘못된 경우 */
class InvalidSnapshotError extends Error {}

/** 온통청년의 공통 표시값과 자격, 기간 및 링크를 검수용 경고로 변환 */
function youthWarnings(policy: YouthPolicy, regions: ReadonlyMap<string, CommonRegion>) {
  const { warn, sorted } = collectWarnings();
  if (!policy.description) warn('MISSING_VALUE', 'plcyExplnCn');
  if (!policy.benefitText) warn('MISSING_VALUE', 'plcySprtCn');
  if (!policy.targetText) warn('MISSING_VALUE', 'addAplyQlfcCndCn');
  if (policy.unknownCategories.length) warn('UNMAPPED_CATEGORY', 'lclsfNm');

  const links = ['aplyUrlAddr', 'refUrlAddr1', 'refUrlAddr2'];
  let validLink = false;
  for (const field of links) {
    const value = policy.rawJson[field];
    if (httpUrl(value)) validLink = true;
    else if (typeof value === 'string' && value.trim()) warn('INVALID_LINK', field);
  }
  if (!validLink) warn('NO_LINK', ...links);
  const { ageMin, ageMax, conditionStates, sourceModifiedAt, sourceRegisteredAt } = policy;
  if (ageMin !== null || ageMax !== null) {
    if (ageMin === null || ageMax === null || ageMin < 0 || ageMax > 120 || ageMin > ageMax || ageMax === 0) {
      warn('INVALID_VALUE', 'sprtTrgtMinAge', 'sprtTrgtMaxAge');
    } else if (conditionStates.age === 'UNKNOWN' && [policy.description, policy.benefitText,
      policy.targetText, policy.participationRestriction].some((text) => text && /만\s*\d+\s*세|(?:연령|나이)\s*(?:제한|무관)/u.test(text))) {
      warn('CONFLICTING_VALUE', 'sprtTrgtMinAge', 'sprtTrgtMaxAge', 'addAplyQlfcCndCn');
    }
  }
  for (const [field, codes, pattern, state] of [
    ['jobCd', policy.jobCodes, /^00130(?:0[1-9]|10)$/, conditionStates.job],
    ['schoolCd', policy.schoolCodes, /^00490(?:0[1-9]|10)$/, conditionStates.school],
  ] as const) {
    if (codes?.some((code) => !pattern.test(code))) warn('INVALID_VALUE', field);
    else if (codes && state === 'UNKNOWN') warn('CONFLICTING_VALUE', field, 'addAplyQlfcCndCn');
  }
  if (policy.regionCodes?.some((code) => !regions.has(code))) warn('INVALID_VALUE', 'zipCd');
  else if (policy.regionCodes && conditionStates.region === 'UNKNOWN') warn('CONFLICTING_VALUE', 'zipCd', 'addAplyQlfcCndCn');
  if (sourceModifiedAt && sourceRegisteredAt && sourceModifiedAt < sourceRegisteredAt) {
    warn('CONFLICTING_VALUE', 'frstRegDt', 'lastMdfcnDt');
  }
  const code = policy.applicationPeriodCode;
  const period = policy.applicationPeriodRaw?.trim();
  const always = code === '0057002';
  const unknown = !!code && !['0057001', '0057002', '0057003'].includes(code);
  if (unknown) warn('INVALID_VALUE', 'aplyPrdSeCd');
  if (always && period && period !== '상시') warn('CONFLICTING_VALUE', 'aplyPrdSeCd', 'aplyYmd');
  if (code !== '0057003' && (unknown || (always ? !!period && period !== '상시' : !policy.applicationStartDate))) {
    warn('APPLICATION_PERIOD_REVIEW', 'aplyPrdSeCd', 'aplyYmd');
  }
  return sorted();
}

/** 수집과 같은 변환 및 해시 함수를 사용하고 보관된 버전의 식별자를 검증 */
export function transformReviewSnapshot(
  identity: Identity, raw: Raw, regions: ReadonlyMap<string, CommonRegion>,
) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (identity.source === 'gov24' && isGov24Snapshot(raw, identity.externalId)) return transformGov24CollectionPolicy(raw);
    if (identity.source === 'youthcenter' && typeof raw.plcyNo === 'string' && typeof raw.plcyNm === 'string') {
      if (raw.plcyNo !== identity.externalId) throw new InvalidSnapshotError('검수 스냅샷과 원본의 출처 또는 외부 ID가 다릅니다.');
      return transformYouthCenterCollectionPolicy({ ...raw, plcyNo: raw.plcyNo, plcyNm: raw.plcyNm }, regions);
    }
  }
  throw new InvalidSnapshotError('검수 스냅샷의 원본 정책 형식이 올바르지 않습니다.');
}

/** 손상된 후보 하나가 전체 대기나 이력 조회를 막지 않도록 해당 후보에 표시 */
export function inspectSnapshot(
  identity: Identity, raw: Raw, hash: string, regions: ReadonlyMap<string, CommonRegion>,
): { valid: boolean; warnings: QualityWarning[] } {
  try {
    const policy = transformReviewSnapshot(identity, raw, regions);
    const warnings = policy.source === 'gov24' ? policy.warnings : youthWarnings(policy, regions);
    return { valid: policy.contentHash === hash, warnings };
  } catch (error) {
    if (!(error instanceof IngestionError) && !(error instanceof InvalidSnapshotError)) throw error;
    const { warn, sorted } = collectWarnings();
    warn('INVALID_VALUE', error instanceof IngestionError && error.field ? error.field : 'rawSnapshot');
    return { valid: false, warnings: sorted() };
  }
}
