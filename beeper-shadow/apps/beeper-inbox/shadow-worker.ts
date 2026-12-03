import type { Settings } from "#config";
import worker from "#worker";

export { BeeperAccount, CodexRelay, LinearMetadata } from "#worker";

export default {
  fetch(request: Request, env: Settings) {
    return worker.fetch(request, env);
  },
  scheduled(event: unknown, env: Settings) {
    return worker.scheduled(event, env);
  },
};
