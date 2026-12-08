/** What a deploy request carries: each plugin's name, the mirror it comes from, and the commit. */
export interface DeployRequest {
  plugins?: { name?: unknown; mirror?: unknown; commit?: unknown }[];
}
