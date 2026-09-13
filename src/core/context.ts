/**
 * Context view — the raw message array for a branch.
 *
 * Only `optimizer/index.ts` and tests may call this. Everything else goes
 * through `buildRequest`, so there is exactly one path from events to a
 * provider request and exactly one place to keep the prefix stable.
 *
 * Pure and clock-free: same events in, same messages out.
 */

import { readStr } from "./events.ts";
import type { Session } from "./session.ts";

export interface MsgToolCall {
      id: string;
      name: string;
      /** Raw JSON string exactly as the provider streamed it (fragments joined). */
      args: string;
}

export interface Msg {
      role: "system" | "user" | "assistant" | "tool";
      content: string;
      reasoning?: string;
      toolCalls?: MsgToolCall[];
      /** Set on `role: "tool"` messages. */
      toolCallId?: string;
      /** Tool name on `role: "tool"`, for display and compression. */
      name?: string;
}

export function materialize(session: Session, branchId?: string): Msg[] {
      const msgs: Msg[] = [];
      for (const event of session.eventsOf(
            branchId ?? session.currentBranchId,
      )) {
            switch (event.kind) {
                  case "user_message": {
                        msgs.push({
                              role: "user",
                              content: readStr(event.data, "text") ?? "",
                        });
                        break;
                  }
                  case "assistant_message": {
                        const reasoning = readStr(event.data, "reasoning");
                        const msg: Msg = {
                              role: "assistant",
                              content: readStr(event.data, "text") ?? "",
                        };
                        if (reasoning) msg.reasoning = reasoning;
                        msgs.push(msg);
                        break;
                  }
                  case "tool_call": {
                        const call: MsgToolCall = {
                              id: readStr(event.data, "callId") ?? "",
                              name: readStr(event.data, "name") ?? "",
                              args: stringifyArgs(event.data.args),
                        };
                        const last = msgs[msgs.length - 1];
                        if (last && last.role === "assistant") {
                              last.toolCalls = [
                                    ...(last.toolCalls ?? []),
                                    call,
                              ];
                        } else {
                              msgs.push({
                                    role: "assistant",
                                    content: "",
                                    toolCalls: [call],
                              });
                        }
                        break;
                  }
                  case "tool_result": {
                        const msg: Msg = {
                              role: "tool",
                              content: readStr(event.data, "output") ?? "",
                              toolCallId: readStr(event.data, "callId") ?? "",
                        };
                        const name = readStr(event.data, "name");
                        if (name) msg.name = name;
                        msgs.push(msg);
                        break;
                  }
                  default:
                        // usage, note, error, fork, branch_switch, and anything a newer version
                        // wrote: not conversation content.
                        break;
            }
      }
      return msgs;
}

function stringifyArgs(args: unknown): string {
      if (typeof args === "string") return args;
      if (args === undefined || args === null) return "{}";
      return JSON.stringify(args);
}
