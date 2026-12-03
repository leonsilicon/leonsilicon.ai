import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export class SlackFeed extends DurableObject {}
export class FeedWakes extends WorkerEntrypoint<unknown> {}
export class FeedControls extends WorkerEntrypoint<unknown> {}

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
