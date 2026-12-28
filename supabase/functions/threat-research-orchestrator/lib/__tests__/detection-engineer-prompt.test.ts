// @vitest-environment node
import { expect, it } from 'vitest';
import { buildSystemPrompt } from '../agents/detection-engineer';
import { DEFENDER_DETECTION_REQUIREMENT } from '../../../_shared/defender-readiness';

it("states Microsoft's detection columns once for KQL and leaves the rest of the prompt alone", () => {
  const kql = buildSystemPrompt('KQL');
  expect(kql.split(DEFENDER_DETECTION_REQUIREMENT)).toHaveLength(2);
  expect(kql.replace(`\n- ${DEFENDER_DETECTION_REQUIREMENT}`, '').split('KQL').join('SPL'))
    .toBe(buildSystemPrompt('SPL').split('KQL').join('SPL'));
});
