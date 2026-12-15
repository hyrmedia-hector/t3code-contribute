import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  CommandId,
  MessageId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2TurnItem,
  type ProviderSessionId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";
import type * as ProviderSessionManager from "./ProviderSessionManager.ts";
import type * as ThreadManagementService from "./ThreadManagementService.ts";

const RETRY_MESSAGE_PREFIX = "message:auth-retry:";

// Codex and OpenCode only pass the gateway's text through. LiteLLM answers an
// expired or revoked key with "Authentication Error, ..." and HTTP 401.
// A bare 401 or "unauthorized" is too common in tool output to count.
const AUTH_REJECTION_TEXT =
  /\bstatus(?:\s*code)?\b\W{0,3}401\b|\b401\s+unauthori[sz]ed\b|authentication error,.*(?:token|key)|invalid proxy server token/i;

export const isGatewayAuthRejection = (failure: OrchestrationV2ProviderFailure): boolean =>
  failure.code === "api_error_401" || AUTH_REJECTION_TEXT.test(failure.message);

// Sending the message again is only safe when the failed turn changed nothing:
// a gateway 401 normally arrives on the first model call, before any tool.
const HARMLESS_TURN_ITEMS: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_message",
  "error",
  "system_notice",
  "checkpoint",
]);

const turnHadSideEffects = (items: ReadonlyArray<OrchestrationV2TurnItem>): boolean =>
  items.some((item) => !HARMLESS_TURN_ITEMS.has(item.type));

/**
 * Providers that keep the key they started with (LiteLLM instances) fail once
 * that key expires. Replace the session, which makes the next process read the
 * renewed key, and send the user's message again, once.
 */
export const retryAfterGatewayAuthRejection = Effect.fn(
  "ProviderAuthRetry.retryAfterGatewayAuthRejection",
)(function* (input: {
  readonly threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getThreadRecords" | "dispatch"
  >;
  readonly providerSessions: Pick<
    ProviderSessionManager.ProviderSessionManagerV2["Service"],
    "refreshCredentialsIfIdle"
  >;
  readonly threadId: ThreadId;
  readonly sourceRunId: RunId;
  readonly providerSessionId: ProviderSessionId;
}) {
  const { threads, providerSessions } = input;
  const messageId = MessageId.make(`${RETRY_MESSAGE_PREFIX}${input.sourceRunId}`);
  const load = () =>
    threads.getThreadRecords(input.threadId, ["messages", "runs"], {
      messageIds: [messageId],
    });
  const projection = yield* load();
  const source = projection.runs.find((run) => run.id === input.sourceRunId);
  if (
    !source ||
    source.status !== "failed" ||
    source.userMessageId.startsWith(RETRY_MESSAGE_PREFIX)
  )
    return;
  const canRetry = (records: typeof projection) =>
    records.thread.providerInstanceId === source.providerInstanceId &&
    !records.messages.some((message) => message.id === messageId) &&
    records.runs.some((run) => run.id === source.id && run.status === "failed") &&
    !records.runs.some(
      (run) =>
        run.id !== source.id &&
        run.status !== "queued" &&
        !cancelledBeforeStart(run) &&
        runRanAfter(run, source),
    );
  if (!canRetry(projection)) return;
  const sourceRecords = yield* threads.getThreadRecords(input.threadId, ["messages", "turnItems"], {
    messageIds: [source.userMessageId],
    turnItemRunIds: [source.id],
  });
  if (turnHadSideEffects(sourceRecords.turnItems.filter((item) => item.runId === source.id)))
    return;
  const sourceMessage = sourceRecords.messages.find(
    (message) => message.id === source.userMessageId,
  );
  if (sourceMessage === undefined) return;

  if (!(yield* providerSessions.refreshCredentialsIfIdle(input.providerSessionId))) return;
  // The user can start another turn or change providers while the CLI refreshes.
  if (!canRetry(yield* load())) return;
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:auth-retry:${input.sourceRunId}`),
    threadId: input.threadId,
    messageId,
    text: sourceMessage.text,
    ...(sourceMessage.context === undefined ? {} : { context: sourceMessage.context }),
    attachments: sourceMessage.attachments,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "The gateway rejected the key. T3 Code checked your sign-in and retried once.",
      detail: sourceMessage.text,
    },
    modelSelection: source.modelSelection,
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  });
});
