// One check, as the systemd timer runs it every two minutes on the Paperclip host. README.md says
// what it is for; decide.ts what it decides.

import {
  agentSide,
  CONFIRMATIONS,
  claudeSettings,
  codexSettings,
  decide,
  isRecord,
  type Json,
  type Kept,
  paidEnv,
  pickConnections,
  providerOut,
  type State,
  type View,
} from "#decide";
import { hostPaperclip, loadConfig, loadJson, type Paperclip, paused, saveJson } from "#paperclip";

export interface PaperclipFailoverOptions {
  /** The watchdog's config file, which holds this check's settings too. */
  config: string;
  /** Print what a check sees and would do; change nothing. */
  status: boolean;
}

const enc = encodeURIComponent;

/** What `decide` needs, with the agents it manages, or null when Paperclip did not answer. */
function read(
  paperclip: Paperclip,
  primaryGrant: string,
  claudeGrant: string,
  moved: Record<string, Kept>,
  now: number,
): { view: View; agents: Json[] } | null {
  const company = paperclip.companyId();
  if (!company) return null;
  const connections = paperclip.api("GET", `/api/companies/${enc(company)}/ai-connections`);
  if (connections.status !== 200 || !isRecord(connections.body)) return null;
  const agents = paperclip.api("GET", `/api/companies/${enc(company)}/agents`);
  if (agents.status !== 200 || !Array.isArray(agents.body)) return null;

  const found = pickConnections(connections.body.connections, primaryGrant, claudeGrant);
  const managed = agents.body.filter(isRecord).filter((agent) => agentSide(agent, moved) !== null);
  const onCodex = managed.filter((agent) => agentSide(agent, moved) === "codex");
  const view: View = {
    ...found,
    onCodex: onCodex.length,
    onClaude: managed.length - onCodex.length,
    blocked: onCodex
      .filter((agent) => paidEnv(agent).length > 0)
      .map((agent) => String(agent.name)),
    out: null,
  };
  const primary = found.primary;
  if (primary) {
    if (primary.status !== "connected") {
      view.out = { why: "signed_out", detail: String(primary.status) };
    } else {
      const usage = paperclip.api(
        "GET",
        `/api/companies/${enc(company)}/ai-connections/${enc(String(primary.id))}/usage?grantId=${enc(String(primary.grantId))}`,
        undefined,
        30,
      );
      view.out = usage.status === 200 ? providerOut(usage.body, now) : null;
    }
  }
  return { view, agents: managed };
}

export async function paperclipFailover(
  options: PaperclipFailoverOptions,
  paperclipFor: typeof hostPaperclip = hostPaperclip,
  now = Date.now() / 1000,
): Promise<number> {
  const config = loadConfig(options.config);
  if (!options.status && (config.failover === "off" || paused(config))) return 0;
  const stateFile = config.failoverStateFile;
  const state = loadJson(stateFile) as State;
  const moved: Record<string, Kept> = {
    ...(isRecord(state.moved) ? (state.moved as Record<string, Kept>) : {}),
  };
  const paperclip = paperclipFor(config);
  const seen = read(paperclip, config.failoverPrimaryGrant, config.failoverClaudeGrant, moved, now);
  const decided = seen
    ? decide(seen.view, state, now)
    : { actions: [], messages: [], state: { ...state } };

  if (options.status) {
    console.log(JSON.stringify({ view: seen?.view ?? null, before: state, ...decided }, null, 1));
    return 0;
  }

  const next: State = { ...decided.state, moved };
  delete next.cost; // The API key's cost record (until 2026-12-15): nothing reads it now.
  const messages = [...decided.messages];
  const patch = (agent: Json, body: Json) => {
    const done = paperclip.api("PATCH", `/api/agents/${enc(String(agent.id))}`, body);
    if (done.status !== 200)
      console.error(`could not change ${String(agent.name)}: HTTP ${done.status}`);
    return done.status === 200;
  };

  const pendingBefore = Array.isArray(state.pending) ? state.pending.map(String) : [];
  for (const action of decided.actions) {
    let ok = true;
    let changed = 0;
    const woke: Json[] = [];
    if (action.do === "subscription_default") {
      const primary = seen!.view.primary!;
      ok =
        paperclip.api(
          "PUT",
          `/api/companies/${enc(paperclip.companyId())}/ai-connections/default`,
          {
            grantId: primary.grantId,
          },
        ).status === 200;
    } else if (action.do === "to_claude") {
      const claude = seen!.view.claude;
      for (const agent of claude ? seen!.agents : []) {
        if (agentSide(agent, moved) !== "codex" || paidEnv(agent).length > 0) continue;
        const { body, keep } = claudeSettings(agent, claude!, {
          model: config.failoverClaudeModel,
          effort: config.failoverClaudeEffort,
        });
        if (!patch(agent, body)) {
          ok = false;
          continue;
        }
        moved[String(agent.id)] = keep;
        changed += 1;
        woke.push(agent);
        // At once, with what Leon is to hear: without it, an agent moved by a check that then died
        // would stay on Claude, and the move would go unsaid.
        saveJson(stateFile, {
          ...state,
          moved,
          pending: [...pendingBefore, ...messages, action.say],
        });
      }
    } else {
      for (const agent of seen!.agents) {
        const kept = moved[String(agent.id)];
        if (agentSide(agent, moved) !== "claude" || !kept) continue;
        if (!patch(agent, codexSettings(agent, kept))) {
          ok = false;
          continue;
        }
        delete moved[String(agent.id)];
        changed += 1;
        saveJson(stateFile, {
          ...state,
          moved,
          pending: [...pendingBefore, ...messages, action.say],
        });
      }
    }
    const active = Object.keys(moved).length > 0 ? "backup" : "primary";
    if (next.active !== active) {
      next.active = active;
      next.since = now;
    }
    if (!ok) {
      // The next check tries again, and Leon hears of it once it is done.
      console.error(`could not ${action.do} for every agent; will retry`);
      if (action.do !== "subscription_default") {
        next.want = action.do === "to_claude" ? "backup" : "primary";
        next.wantCount = CONFIRMATIONS - 1;
      }
    }
    // Said at the first agent that moves to a side; a retry for the agents a half-failed move left
    // behind says nothing more.
    const side = action.do === "to_claude" ? "backup" : "primary";
    if (action.do === "subscription_default" ? ok : changed > 0 && state.active !== side) {
      messages.push(action.say);
    }
    if (action.do === "subscription_default") {
      const told = new Set(next.told ?? []);
      if (ok) told.delete("default_failed");
      else if (!told.has("default_failed")) {
        told.add("default_failed");
        messages.push(
          ":rotating_light: Leon's OpenAI default in Paperclip is an OpenAI API key, which bills every run per token, and Paperclip refused to make the ChatGPT subscription the default. Change it in Paperclip → Connections. I keep trying every two minutes.",
        );
      }
      next.told = [...told];
    }
    console.log(`${action.do}: ${ok ? "done" : "not everywhere"}`);
    // Paperclip holds an agent's new work for up to a day after a run hit the limit, until a run
    // succeeds: this heartbeat is that run.
    for (const agent of woke) {
      if (agent.status === "paused") continue;
      const done = paperclip.api("POST", `/api/agents/${enc(String(agent.id))}/heartbeat/invoke`, {
        reason:
          "The agent's model provider changed: its ChatGPT allowance is used up, so it now runs Claude Code on Leon's Claude subscription (paperclip-failover on the host).",
      });
      console.log(`woke ${String(agent.name)} -> HTTP ${done.status}`);
    }
  }

  // Messages that could not be sent wait for the next check.
  const pending = [...pendingBefore, ...messages];
  let unsent: string[] = [];
  for (const [index, text] of pending.entries()) {
    console.log(text);
    if (!(await paperclip.notify(text))) {
      unsent = pending.slice(index);
      console.error("could not reach Slack; will retry");
      break;
    }
  }
  next.pending = unsent.slice(-10);
  next.active ??= "primary";
  next.since ??= now;
  saveJson(stateFile, next);
  return 0;
}
