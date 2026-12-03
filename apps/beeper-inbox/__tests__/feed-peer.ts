import worker, { FeedControls as Controls } from "../../beeper-to-slack/worker.ts";

export { SlackFeed, FeedWakes } from "../../beeper-to-slack/worker.ts";

export class FeedControls extends Controls {
  override async setEnabled(...input: Parameters<Controls["setEnabled"]>) {
    const status = await super.setEnabled(...input);
    if (input[1] && "FIXTURE_DROP_ACTIVATION" in this.env)
      throw new Error("Synthetic lost feed activation acknowledgement");
    return status;
  }

  override importLegacy(...input: Parameters<Controls["importLegacy"]>) {
    if (input[0] === "instagram2slack" && "FIXTURE_FAIL_IMPORT" in this.env)
      throw new Error("Synthetic terminal importer failure");
    return super.importLegacy(...input);
  }
}

export default worker;
