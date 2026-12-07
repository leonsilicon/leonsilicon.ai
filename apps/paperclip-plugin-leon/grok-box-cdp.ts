import { GROK_BOX_ACTIONS } from "#constants";

type Command = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

export interface BrowserAction {
  action: string;
  tab_id?: string;
  url?: string;
  ref?: number;
  selector?: string;
  text?: string;
  key?: string;
  offset?: number;
}

interface Target {
  targetId: string;
  type: string;
  title: string;
  url: string;
}

interface AXNode {
  ignored: boolean;
  role?: { value: string };
  name?: { value: string };
  backendDOMNodeId?: number;
}

const KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

export function validateBrowserAction(input: BrowserAction): void {
  if (!GROK_BOX_ACTIONS.some((action) => action === input.action))
    throw new Error("Choose a supported browser action.");
  if (input.action === "navigate" || (input.action === "new_tab" && input.url !== undefined)) {
    const url = URL.parse(input.url ?? "");
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
      throw new Error("Pass an HTTP or HTTPS URL without embedded credentials.");
  }
  if (input.action === "click" || input.action === "type") {
    if (!input.tab_id) throw new Error("Pass the tab_id from the snapshot or tab list.");
    const hasRef = Number.isSafeInteger(input.ref) && (input.ref ?? 0) > 0;
    if ((input.ref !== undefined && !hasRef) || hasRef === Boolean(input.selector?.trim()))
      throw new Error("Pass either a snapshot ref or a CSS selector.");
    if (input.action === "type" && !input.text) throw new Error("Pass the text to type.");
  }
  if (input.action === "press" && !Object.hasOwn(KEY_CODES, input.key ?? ""))
    throw new Error(`Choose a key from ${Object.keys(KEY_CODES).join(", ")}.`);
  if (input.action === "close_tab" && !input.tab_id) throw new Error("Pass the tab_id to close.");
}

/** Open one bounded CDP connection per operation. Closing it detaches from Chrome and leaves the tab open. */
export async function runBrowserAction(
  endpoint: string,
  input: BrowserAction,
  deadline: AbortSignal,
) {
  deadline.throwIfAborted();
  const socket = new WebSocket(endpoint);
  const pending = new Map<
    number,
    (message: { result?: unknown; error?: { message: string } }) => void
  >();
  let nextId = 0;
  let sessionId: string | undefined;
  const { promise: disconnected, reject } = Promise.withResolvers<never>();
  socket.addEventListener("message", (event) => {
    try {
      const message = JSON.parse(String(event.data));
      pending.get(message.id)?.(message);
    } catch {
      reject(new Error("The Grok box browser returned an invalid DevTools message."));
    }
  });
  const onDisconnect = () => reject(new Error("Lost the connection to the Grok box browser."));
  const onTimeout = () => reject(new Error("The Grok box browser action timed out."));
  socket.addEventListener("error", onDisconnect);
  socket.addEventListener("close", onDisconnect);
  deadline.addEventListener("abort", onTimeout);

  const command: Command = async <T>(method: string, params?: Record<string, unknown>) => {
    deadline.throwIfAborted();
    const id = ++nextId;
    try {
      return (await Promise.race([
        disconnected,
        new Promise((resolve, reject) => {
          pending.set(id, ({ result, error }) => {
            if (error) reject(new Error(error.message));
            else resolve(result);
          });
          socket.send(JSON.stringify({ id, method, params, sessionId }));
        }),
      ])) as T;
    } finally {
      pending.delete(id);
    }
  };

  try {
    await Promise.race([
      disconnected,
      new Promise<void>((resolve) =>
        socket.addEventListener("open", () => resolve(), { once: true }),
      ),
    ]);
    if (input.action === "new_tab") {
      const { targetId } = await command<{ targetId: string }>("Target.createTarget", {
        url: input.url ?? "about:blank",
      });
      return { tab_id: targetId };
    }

    const { targetInfos } = await command<{ targetInfos: Target[] }>("Target.getTargets");
    const tabs = targetInfos
      .filter((target) => target.type === "page")
      .map(({ targetId, title, url }) => ({ tab_id: targetId, title, url }));
    if (input.action === "tabs") return { tabs };

    if (!input.tab_id && tabs.length > 1)
      throw new Error("More than one tab is open. Use tabs and pass the intended tab_id.");
    const tab = input.tab_id ? tabs.find((item) => item.tab_id === input.tab_id) : tabs[0];
    if (!tab) throw new Error("The tab is unavailable. List tabs or open one with new_tab.");

    if (input.action === "close_tab") {
      const { success } = await command<{ success: boolean }>("Target.closeTarget", {
        targetId: tab.tab_id,
      });
      if (!success) throw new Error("Chrome did not close the tab.");
      return { tab_id: tab.tab_id };
    }
    ({ sessionId } = await command<{ sessionId: string }>("Target.attachToTarget", {
      targetId: tab.tab_id,
      flatten: true,
    }));
    const result = await runTabAction(command, input);
    return input.action === "navigate" ? { tab_id: tab.tab_id, ...result } : { ...tab, ...result };
  } finally {
    deadline.removeEventListener("abort", onTimeout);
    socket.close();
  }
}

async function element(command: Command, input: BrowserAction) {
  if (input.ref !== undefined) return { backendNodeId: input.ref };
  const { root } = await command<{ root: { nodeId: number } }>("DOM.getDocument");
  const { nodeIds } = await command<{ nodeIds: number[] }>("DOM.querySelectorAll", {
    nodeId: root.nodeId,
    selector: input.selector,
  });
  if (nodeIds.length !== 1)
    throw new Error(
      `The CSS selector matched ${nodeIds.length} elements. Use a unique selector or a fresh ref.`,
    );
  return { nodeId: nodeIds[0] };
}

async function runTabAction(command: Command, input: BrowserAction) {
  switch (input.action) {
    case "navigate": {
      const { errorText } = await command<{ errorText?: string }>("Page.navigate", {
        url: input.url,
      });
      if (errorText) throw new Error(errorText);
      return { requested_url: input.url };
    }
    case "snapshot": {
      const { nodes } = await command<{ nodes: AXNode[] }>("Accessibility.getFullAXTree");
      const snapshot = nodes.flatMap(({ ignored, role, name, backendDOMNodeId }) => {
        if (ignored || !role?.value || role.value === "InlineTextBox") return [];
        if (!name?.value && ["none", "generic", "StaticText"].includes(role.value)) return [];
        return [{ role: role.value, name: name?.value?.slice(0, 300), ref: backendDOMNodeId }];
      });
      const offset = Math.max(0, Math.trunc(input.offset ?? 0));
      const end = offset + 100;
      return {
        snapshot: snapshot.slice(offset, end),
        next_offset: end < snapshot.length ? end : null,
      };
    }
    case "click": {
      const target = await element(command, input);
      await command("DOM.scrollIntoViewIfNeeded", target);
      const { object } = await command<{ object: { objectId: string } }>("DOM.resolveNode", target);
      const { result } = await command<{ result: { value?: { x: number; y: number } } }>(
        "Runtime.callFunctionOn",
        {
          objectId: object.objectId,
          functionDeclaration: `function () {
            const rect = this.getBoundingClientRect();
            const x = (Math.max(rect.left, 0) + Math.min(rect.right, innerWidth)) / 2;
            const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
            const hit = this.getRootNode().elementFromPoint(x, y);
            if (this.ownerDocument.defaultView === this.ownerDocument.defaultView.top && this.contains(hit))
              return {x, y};
          }`,
          returnByValue: true,
        },
      );
      if (!result.value) throw new Error("The element cannot be clicked. Take a fresh snapshot.");
      const position = { ...result.value, button: "left", clickCount: 1 };
      await command("Input.dispatchMouseEvent", { type: "mousePressed", ...position });
      await command("Input.dispatchMouseEvent", { type: "mouseReleased", ...position });
      return {};
    }
    case "type":
      await command("DOM.focus", await element(command, input));
      await command("Input.insertText", { text: input.text });
      return {};
    case "press": {
      const key = input.key!;
      const event = { key, code: key, windowsVirtualKeyCode: KEY_CODES[key] };
      await command("Input.dispatchKeyEvent", {
        type: "keyDown",
        ...event,
        text: key === "Enter" ? "\r" : undefined,
      });
      await command("Input.dispatchKeyEvent", { type: "keyUp", ...event });
      return {};
    }
    default:
      throw new Error("Choose a supported tab action.");
  }
}
