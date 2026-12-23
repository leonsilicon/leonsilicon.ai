/**
 * Where every request to leonsilicon.ai goes: the NanoClaw instance's dashboard, which answers only on
 * the tailnet (apps/nanoclaw-leon/README.md). The other hostnames are separate Workers.
 */
export const DESTINATION = "https://nanoclaw.leonsilicon.io/";

export default {
  fetch(_request: Request): Response {
    // Temporary, because browsers keep a 301 and the instance has moved before.
    return Response.redirect(DESTINATION, 302);
  },
};
