import "../src/db.ts";
import { all } from "../src/db.ts";
import { buildEpisodeCognitionPlan } from "../src/cognition/character-cognition.ts";

const episodes = all<{ id: string; code: string; title: string; ord: number }>(
  "SELECT id, code, title, ord FROM episodes WHERE ord BETWEEN 1 AND 3 ORDER BY ord",
);

if (episodes.length === 0) {
  console.log("没有找到第 1–3 集，未写入试点数据。");
  process.exit(0);
}

for (const episode of episodes) {
  const plan = buildEpisodeCognitionPlan(episode.id, { enabled: true, applyToShots: true });
  console.log(JSON.stringify({
    episode: episode.code,
    title: episode.title,
    characters: plan.characters.map((item) => ({
      name: item.characterName,
      before: item.familiarityBefore,
      after: item.familiarityAfter,
      appearances: item.appearanceCount,
    })),
    plannedShots: plan.qc.summary.plannedShots,
    introductions: plan.qc.summary.introductionTasks,
    reinforcements: plan.qc.summary.reinforcementTasks,
    qc: plan.qc.status,
    issues: plan.qc.issues.map((item) => item.message),
  }, null, 2));
}

console.log("第 1–3 集人物认知试点已写入；未修改任何既有提示词或媒体产物。");
