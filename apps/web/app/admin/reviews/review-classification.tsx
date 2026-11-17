import type { ReviewClassification } from '@youth-kkultong/shared';

const importanceLabels = { HIGH: '중요', NORMAL: '일반', LOW: '경미' };

/** 목록과 상세에서 신규 및 변경 중요도를 같은 배지로 표시 */
export function ReviewImportanceBadge({ importance }: Pick<ReviewClassification, 'importance'>) {
  return <span className={`admin-review-kind ${importance === null ? 'is-new' : `is-changed is-${importance.toLowerCase()}`}`}>
    {importance === null ? '신규' : `변경 [${importanceLabels[importance]}]`}
  </span>;
}

/** 후보 유형과 분류 요약의 형식을 확인해 손상된 응답을 정상 분류로 표시하지 않음 */
export function isReviewClassification(value: unknown): value is ReviewClassification {
  if (typeof value !== 'object' || value === null) return false;
  const review = value as Record<string, unknown>;
  if (!Array.isArray(review.unclassifiedFields) || !review.unclassifiedFields.every((key) => typeof key === 'string')) return false;
  if (review.kind === 'NEW') {
    return review.importance === null && review.unclassifiedFields.length === 0 && review.classificationWarning === null;
  }
  return review.kind === 'CHANGED' && typeof review.importance === 'string' && Object.hasOwn(importanceLabels, review.importance)
    && (review.classificationWarning === null || review.classificationWarning === 'INVALID_REVIEW_SNAPSHOT');
}
