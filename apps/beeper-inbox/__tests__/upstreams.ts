export default {
  async fetch(request: Request, env: { FIXTURE_ORIGIN: string }) {
    const origin = new URL(env.FIXTURE_ORIGIN);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port)
      throw new Error("Expected a loopback fixture");
    const from = new URL(request.url);
    const destination = new Map([
      ["slack.com", "slack"],
      ["api.openai.com", "openai"],
      ["grok.invalid", "grok"],
      ["slack.invalid", "slack"],
      ["linear.invalid", "linear"],
      ["slack-puppet.internal", "slack"],
    ]).get(from.hostname);
    if (!destination) throw new Error("Unexpected upstream fixture");
    const target = new URL("/" + destination + from.pathname + from.search, origin);
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    try {
      return await fetch(target, {
        method: request.method,
        headers,
        body: request.body ? await request.arrayBuffer() : null,
        redirect: "manual",
      });
    } catch (error) {
      console.error("Offline upstream failed", error);
      throw error;
    }
  },
};
