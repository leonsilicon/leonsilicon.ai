/** Where every request to leonsilicon.ai goes. The other hostnames are separate Workers. */
export const DESTINATION = "https://curious-rowan-295957.hostingersite.com/";

export default {
  fetch(_request: Request): Response {
    return Response.redirect(DESTINATION, 301);
  },
};
