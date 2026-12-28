WITH decisions AS (
  SELECT created_at, document->>'targetId' AS job_id,
         document->'prReviewDecision' AS decision
  FROM faultline_audits
  WHERE organization_id = 'org_initial'
    AND document->>'action' = 'investigation.pr-review.assessed'
    AND created_at >= now() - interval '7 days'
), measured AS (
  SELECT decisions.*,
         (SELECT jsonb_build_object(
           'attempts', count(*),
           'inputTokens', sum((usage->>'inputTokens')::bigint),
           'outputTokens', sum((usage->>'outputTokens')::bigint),
           'cachedInputTokens', sum((usage->>'cachedInputTokens')::bigint),
           'reasoningOutputTokens', sum((usage->>'reasoningOutputTokens')::bigint)
         ) FROM jsonb_array_elements(decision->'attemptUsage') usage) AS tokens
  FROM decisions
), inquiries AS (
  SELECT min(created_at) AS assessed_at, job_id,
         decision->>'inquiryId' AS inquiry_id,
         decision->>'reviewId' AS review_id,
         decision->>'headSha' AS head_sha,
         decision->>'inputHash' AS input_hash,
         jsonb_object_agg(decision->>'path', decision || jsonb_build_object('tokens', tokens)) AS paths
  FROM measured
  GROUP BY job_id, decision->>'inquiryId', decision->>'reviewId',
           decision->>'headSha', decision->>'inputHash'
)
SELECT assessed_at, job_id, inquiry_id, review_id, head_sha, input_hash,
       paths->'luna'->>'model' AS luna_model,
       paths->'luna'->'result' AS luna_result,
       paths->'jev'->>'model' AS jev_model,
       paths->'jev'->'result' AS jev_result,
       paths->'luna'->'result' = paths->'jev'->'result' AS exact_agreement,
       paths->'luna'->'result'->'ready' = paths->'jev'->'result'->'ready' AS readiness_agreement,
       paths->'luna'->>'latencyMs' AS luna_ms,
       paths->'jev'->>'latencyMs' AS jev_ms,
       paths->'luna'->'tokens' AS luna_tokens,
       paths->'jev'->'tokens' AS jev_tokens,
       (paths->'luna'->'cost'->>'estimatedUsd')::numeric AS luna_estimated_usd,
       (paths->'jev'->'cost'->>'estimatedUsd')::numeric AS jev_estimated_usd,
       paths->'luna'->'cost' AS luna_cost_basis,
       paths->'jev'->'cost' AS jev_cost_basis,
       paths->'luna'->>'error' AS luna_error,
       paths->'jev'->>'error' AS jev_error
FROM inquiries
ORDER BY assessed_at DESC;
