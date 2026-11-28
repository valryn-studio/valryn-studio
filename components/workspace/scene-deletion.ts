import { t } from "@/src/i18n";
/** What a scene delete takes with it, as the confirm dialog says it. */
export interface SceneDeletionImpact {
  shots: number;
  takes: number;
  cues?: number;
}

export function sceneDeletionDetail(impact: SceneDeletionImpact): string {
  const both = (parts: string[]) => parts.reduce((a, b) => t("common.and", { a, b }));
  const takes = impact.takes;
  const cues = impact.cues ?? 0;
  const trashed = [
    takes > 0 ? t(takes === 1 ? "sceneDelete.takes_one" : "sceneDelete.takes_other", { count: takes }) : null,
    cues > 0 ? t(cues === 1 ? "sceneDelete.cues_one" : "sceneDelete.cues_other", { count: cues }) : null,
  ].filter((part): part is string => !!part);
  if (impact.shots === 0 && !trashed.length) return t("sceneDelete.noShots");
  const actions = [
    impact.shots > 0 ? t(impact.shots === 1 ? "sceneDelete.shots_one" : "sceneDelete.shots_other", { count: impact.shots }) : null,
    trashed.length ? t("sceneDelete.trash", { items: both(trashed) }) : null,
  ].filter((part): part is string => !!part);
  return t("sceneDelete.will", { actions: both(actions) });
}
