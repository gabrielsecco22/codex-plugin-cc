// Child process for state-concurrency.test.mjs: hammers one workspace's job index.
import { upsertJob } from "../plugins/codex/scripts/lib/state.mjs";

const [workspace, id, rounds] = process.argv.slice(2);
upsertJob(workspace, { id, status: "queued", summary: id });
for (let round = 1; round <= Number(rounds); round += 1) {
  upsertJob(workspace, { id, phase: `step-${round}` });
}
upsertJob(workspace, { id, status: "completed", phase: "done" });
