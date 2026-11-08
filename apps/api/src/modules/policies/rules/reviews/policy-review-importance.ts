import type { JsonValue, ReviewClassification, ReviewImportance, ReviewKind } from '@youth-kkultong/shared';
import { calculatePolicyFieldDiff } from './policy-field-diff';

/** MVP3 SPEC 2.2절의 원본 60개 필드 등급. NULL은 조회수 비교 제외를 표시 */
export const POLICY_REVIEW_FIELD_IMPORTANCE = Object.freeze({
  plcyNo: 'HIGH',
  bscPlanCycl: 'NORMAL',
  bscPlanPlcyWayNo: 'NORMAL',
  bscPlanFcsAsmtNo: 'NORMAL',
  bscPlanAsmtNo: 'NORMAL',
  pvsnInstGroupCd: 'NORMAL',
  plcyPvsnMthdCd: 'HIGH',
  plcyAprvSttsCd: 'HIGH',
  plcyNm: 'NORMAL',
  plcyKywdNm: 'LOW',
  plcyExplnCn: 'NORMAL',
  lclsfNm: 'NORMAL',
  mclsfNm: 'NORMAL',
  plcySprtCn: 'HIGH',
  sprvsnInstCd: 'NORMAL',
  sprvsnInstCdNm: 'NORMAL',
  sprvsnInstPicNm: 'NORMAL',
  operInstCd: 'NORMAL',
  operInstCdNm: 'NORMAL',
  operInstPicNm: 'NORMAL',
  sprtSclLmtYn: 'HIGH',
  aplyPrdSeCd: 'HIGH',
  bizPrdSeCd: 'HIGH',
  bizPrdBgngYmd: 'HIGH',
  bizPrdEndYmd: 'HIGH',
  bizPrdEtcCn: 'HIGH',
  plcyAplyMthdCn: 'HIGH',
  srngMthdCn: 'HIGH',
  aplyUrlAddr: 'HIGH',
  sbmsnDcmntCn: 'HIGH',
  etcMttrCn: 'HIGH',
  refUrlAddr1: 'NORMAL',
  refUrlAddr2: 'NORMAL',
  sprtSclCnt: 'HIGH',
  sprtArvlSeqYn: 'HIGH',
  sprtTrgtMinAge: 'HIGH',
  sprtTrgtMaxAge: 'HIGH',
  sprtTrgtAgeLmtYn: 'HIGH',
  mrgSttsCd: 'HIGH',
  earnCndSeCd: 'HIGH',
  earnMinAmt: 'HIGH',
  earnMaxAmt: 'HIGH',
  earnEtcCn: 'HIGH',
  addAplyQlfcCndCn: 'HIGH',
  ptcpPrpTrgtCn: 'HIGH',
  inqCnt: null,
  rgtrInstCd: 'NORMAL',
  rgtrInstCdNm: 'NORMAL',
  rgtrUpInstCd: 'NORMAL',
  rgtrUpInstCdNm: 'NORMAL',
  rgtrHghrkInstCd: 'NORMAL',
  rgtrHghrkInstCdNm: 'NORMAL',
  zipCd: 'HIGH',
  plcyMajorCd: 'HIGH',
  jobCd: 'HIGH',
  schoolCd: 'HIGH',
  aplyYmd: 'HIGH',
  frstRegDt: 'LOW',
  lastMdfcnDt: 'LOW',
  sbizCd: 'HIGH',
} satisfies Record<string, ReviewImportance | null>);

/** 검수 기준본과 변경본의 필드 차이에서 최고 중요도와 미분류 키를 계산 */
export function calculatePolicyReviewImportance(
  kind: ReviewKind,
  baseRawSnapshot: JsonValue | undefined,
  rawSnapshot: JsonValue | undefined,
): ReviewClassification {
  // 신규(NEW)는 제외
  if (kind === 'NEW') return { importance: null, unclassifiedFields: [], classificationWarning: null };

  // DB에 보관된 값이 객체인지 먼저 확인
  if (!baseRawSnapshot || typeof baseRawSnapshot !== 'object' || Array.isArray(baseRawSnapshot)
    || !rawSnapshot || typeof rawSnapshot !== 'object' || Array.isArray(rawSnapshot)) {
    return { importance: 'HIGH', unclassifiedFields: [], classificationWarning: 'INVALID_REVIEW_SNAPSHOT' };
  }

  // 변경(CHANGED)인데 비교 결과가 없다면 이상한 상태이므로 경고함
  const differences = calculatePolicyFieldDiff(baseRawSnapshot, rawSnapshot);
  if (differences.length === 0) {
    return { importance: 'HIGH', unclassifiedFields: [], classificationWarning: 'INVALID_REVIEW_SNAPSHOT' };
  }

  let importance: ReviewImportance = 'LOW'; // 중요도 (최소 LOW부터 시작)
  const unclassifiedFields: string[] = []; // 미분류 필드 목록

  // 중요도 + 미분류 필드 추출
  for (const { key } of differences) {
    // 등급표에 해당 키가 있으면 표에서 해당 등급을 꺼내서 사용, 없다면 null을 저장
    const grade = Object.hasOwn(POLICY_REVIEW_FIELD_IMPORTANCE, key)
      ? POLICY_REVIEW_FIELD_IMPORTANCE[key as keyof typeof POLICY_REVIEW_FIELD_IMPORTANCE] : null;

    // 존재하지 않는 키(null)는 별도 배열로 저장
    if (grade === null) unclassifiedFields.push(key);

    // HIGH를 만난 뒤에도 끝까지 읽어 미분류 키를 빠짐없이 모음
    if (grade === null || grade === 'HIGH') importance = 'HIGH';
    else if (grade === 'NORMAL' && importance === 'LOW') importance = 'NORMAL';
  }

  // 기존 비교 함수가 필드 키를 정렬하므로 미분류 목록도 문자열 오름차순으로 반환
  return { importance, unclassifiedFields, classificationWarning: null };
}
