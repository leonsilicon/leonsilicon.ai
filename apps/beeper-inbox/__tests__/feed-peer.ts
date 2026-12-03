import worker, { FeedControls as Controls } from "../../beeper-to-slack/worker.ts";

export { SlackFeed, FeedWakes } from "../../beeper-to-slack/worker.ts";

export class FeedControls extends Controls {
  override importLegacy(...input: Parameters<Controls["importLegacy"]>) {
    if (input[0] === "instagram2slack") throw new Error("Synthetic terminal importer failure");
    return super.importLegacy(...input);
  }
}

export default worker;
