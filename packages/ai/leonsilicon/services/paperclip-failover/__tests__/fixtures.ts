// What the tests share: Paperclip's answers and the agent as they were seen on the host.

import type { Json } from "#decide";

export const NOW = 1796751000; // 2026-12-08 17:30 UTC
const RESET = "2026-12-12T14:08:26.000Z";

// Paperclip's probe of the ChatGPT subscription on 2026-12-08, allowance used up.
export const USED_UP = {
  status: "ok",
  source: "codex_wham",
  limits: [
    {
      id: "codex.primary_window",
      resetsAt: RESET,
      allowed: false,
      usedPercent: 100,
      limitReached: true,
    },
    {
      id: "spend_control",
      resetsAt: null,
      limitReached: false,
      usedPercent: null,
    },
  ],
  overage: { available: false, balance: 0, unit: "credits" },
};
export const BACK = {
  status: "ok",
  limits: [
    {
      id: "codex.primary_window",
      resetsAt: RESET,
      allowed: true,
      usedPercent: 3,
      limitReached: false,
    },
  ],
  overage: { available: false },
};

export const PRIMARY = {
  id: "18361946-5196-478a-8493-5ae0fa5e2a97",
  grantId: "primary-grant",
  provider: "openai",
  method: "subscription",
  status: "connected",
};
export const KEY = {
  id: "52a2",
  grantId: "key-grant",
  provider: "openai",
  method: "api_key",
  status: "connected",
};
export const CLAUDE = {
  id: "433eb7f9-9b35-4329-b68c-18c835453efb",
  grantId: "claude-grant",
  provider: "anthropic",
  method: "subscription",
  status: "connected",
};

// The agent as Paperclip lists it on 2026-12-15, env values redacted as the API shows them.
export const CODEX_AGENT: Json = {
  id: "5df99611-8eee-49b6-acce-b1658e2fab82",
  name: "Chief of staff",
  status: "idle",
  adapterType: "codex_local",
  adapterConfig: {
    search: false,
    fastMode: false,
    graceSec: 15,
    timeoutSec: 0,
    paperclipSkillSync: { desiredSkills: ["paperclipai/paperclip/paperclip"] },
    instructionsFilePath: "/paperclip/instances/default/agents/x/instructions/AGENTS.md",
    instructionsBundleMode: "managed",
    dangerouslyBypassApprovalsAndSandbox: true,
    env: { PATH: { type: "plain", value: "***REDACTED***" } },
  },
  runtimeConfig: {
    heartbeat: { enabled: true, intervalSec: 300 },
    aiConnection: {
      mode: "responsible_user",
      method: "subscription",
      provider: "openai",
    },
  },
};
