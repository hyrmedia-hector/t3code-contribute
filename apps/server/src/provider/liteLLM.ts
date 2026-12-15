import {
  TextGenerationError,
  type ModelCapabilities,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type {
  ProviderDriver,
  ProviderDriverCreateInput,
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpClient from "effect/http/HttpClient";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeLiteLLMCli, type LiteLLMStatus } from "./liteLLMCli.ts";
import { makeLiteLLMRequestTags } from "./liteLLMRequestTags.ts";
import { liteLLMShimScript, quoteShell, type LiteLLMHarness } from "./liteLLMShim.ts";

export interface LiteLLMLauncherSpec<Config> {
  readonly harness: LiteLLMHarness;
  readonly configure: (
    config: Config,
    launch: {
      readonly binaryPath: string;
      readonly homeDir: string;
      readonly environment: NodeJS.ProcessEnv;
    },
  ) => Effect.Effect<Config, string>;
  readonly gatewayModelCapabilities?: ModelCapabilities;
  readonly gatewayModelSlug?: (id: string) => string;
  readonly modelPrefix?: string;
  readonly servesModel?: (model: ServerProviderModel, requested: string) => boolean;
}

export type LiteLLMLauncherEnv =
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | SecureRandom.SecureRandom;

class LiteLLMGatewayError extends Schema.TaggedError<LiteLLMGatewayError>()("LiteLLMGatewayError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

type Catalog = Pick<
  LiteLLMLauncherSpec<unknown>,
  "gatewayModelCapabilities" | "gatewayModelSlug" | "modelPrefix" | "servesModel"
>;

function gatewayModels(
  models: ReadonlyArray<ServerProviderModel>,
  ids: ReadonlyArray<string>,
  spec: Catalog,
) {
  const known = new Map(models.map((model) => [model.slug, model]));
  const aliases = new Map<string, ServerProviderModel>();
  for (const model of models) {
    for (const name of [model.slug, model.name, ...(model.aliases ?? [])]) {
      if (!model.isCustom && !aliases.has(name.toLowerCase()))
        aliases.set(name.toLowerCase(), model);
    }
  }
  return ids.map((id) => {
    const slug = (spec.modelPrefix ?? "") + id;
    const found = known.get(slug);
    if (found) return found;
    const alias = aliases.get((spec.gatewayModelSlug?.(id) ?? id).toLowerCase());
    return {
      slug,
      name: id,
      isCustom: false,
      capabilities: alias?.capabilities ?? spec.gatewayModelCapabilities ?? null,
      ...(spec.modelPrefix ? { subProvider: "litellm" } : {}),
    };
  });
}

function applyLiteLLMStatus(
  snapshot: ProviderWorkspaceSnapshot,
  status: LiteLLMStatus,
  spec: Catalog,
): ProviderWorkspaceSnapshot {
  if (!snapshot.enabled) return snapshot;
  const {
    usageLimits: _usage,
    workspaceModels,
    workspaceModelsPending: _pending,
    ...rest
  } = snapshot;
  const authenticated = status.status === "authenticated";
  const models = gatewayModels(snapshot.models, authenticated ? (status.models ?? []) : [], spec);
  const base: ServerProvider = {
    ...rest,
    setup: {
      ...snapshot.setup,
      canAuthenticate: status.status !== "unavailable",
      canInstall: false,
    },
    auth: {
      status: authenticated
        ? "authenticated"
        : status.status === "pending"
          ? "unknown"
          : "unauthenticated",
      label: "LiteLLM SSO",
    },
    models,
  };
  if (status.status === "pending")
    return { ...base, status: "warning", message: "Checking LiteLLM sign-in." };
  if (!authenticated) return { ...base, status: "error", message: status.message };
  if (!status.models)
    return {
      ...base,
      status: "error",
      message: "Could not list the LiteLLM gateway models. Refresh the provider.",
    };
  if (!models.length)
    return { ...base, status: "error", message: "Your LiteLLM gateway has no available models." };
  if (
    !snapshot.installed ||
    (snapshot.status === "error" && snapshot.auth.status !== "unauthenticated")
  )
    return base;
  const { message: _message, ...ready } = base;
  return { ...ready, status: "ready", ...(workspaceModels ? { workspaceModels: models } : {}) };
}

const servesRequestedModel = (
  models: ReadonlyArray<ServerProviderModel>,
  requested: string,
  spec: Catalog,
) =>
  models.some((model) => model.slug === requested || spec.servesModel?.(model, requested) === true);

function withGatewayModels(
  textGeneration: ProviderTextGeneration,
  snapshot: Effect.Effect<ServerProvider>,
  spec: Catalog,
): ProviderTextGeneration {
  const onGatewayModel =
    <I extends { readonly modelSelection: ModelSelection }, A>(
      run: (input: I) => Effect.Effect<A, TextGenerationError>,
    ) =>
    (input: I) =>
      snapshot.pipe(
        Effect.flatMap(({ models }) => {
          const fallback = models[0];
          if (!fallback)
            return Effect.fail(
              new TextGenerationError({
                operation: "LiteLLM",
                detail: "No gateway model is available.",
              }),
            );
          return run(
            servesRequestedModel(models, input.modelSelection.model, spec)
              ? input
              : {
                  ...input,
                  modelSelection: {
                    instanceId: input.modelSelection.instanceId,
                    model: fallback.slug,
                  },
                },
          );
        }),
      );
  return {
    generateTranscriptionPostProcessing: onGatewayModel(
      textGeneration.generateTranscriptionPostProcessing,
    ),
    generateCommitMessage: onGatewayModel(textGeneration.generateCommitMessage),
    generatePrContent: onGatewayModel(textGeneration.generatePrContent),
    generateBranchName: onGatewayModel(textGeneration.generateBranchName),
    generateThreadTitle: onGatewayModel(textGeneration.generateThreadTitle),
    generateReviewGuide: onGatewayModel(textGeneration.generateReviewGuide),
  };
}

const perThreadSessions = (capabilities: OrchestrationV2ProviderCapabilities) => ({
  ...capabilities,
  sessions: { ...capabilities.sessions, supportsMultipleProviderThreadsPerSession: false },
});

export const withLiteLLMLauncher = <Config extends { readonly binaryPath: string }, R, UsageR>(
  driver: ProviderDriver<Config, R, UsageR>,
  spec: LiteLLMLauncherSpec<Config>,
): ProviderDriver<Config, R | LiteLLMLauncherEnv, UsageR> => {
  const create = Effect.fn("LiteLLM.create")(function* (input: ProviderDriverCreateInput<Config>) {
    const fail = (detail: string, cause?: unknown) =>
      new ProviderDriverError({
        driver: driver.driverKind,
        instanceId: input.instanceId,
        detail,
        cause,
      });
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return yield* fail("The LiteLLM launcher is unavailable on Windows.");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const home = yield* HostProcess.HomeDirectory;
    const dir = path.join(host.paths.stateDir, "litellm", input.instanceId);
    const homeDir = path.join(dir, "home");
    const binaryPath = path.join(dir, "bin", spec.harness);
    const variables =
      spec.harness === "pi"
        ? [...input.environment, { name: "PI_CODING_AGENT_DIR", value: homeDir, sensitive: false }]
        : input.environment;
    const env = yield* mergeProviderInstanceEnvironment(variables, yield* HostProcess.Environment);
    const gateway = env.LITELLM_PROXY_URL?.trim().replace(/\/+$/, "") ?? "";
    if (gateway) {
      const url = URL.parse(gateway);
      if (
        !url ||
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        return yield* fail(
          "Set LITELLM_PROXY_URL to an HTTP or HTTPS gateway URL without credentials, query, or fragment.",
        );
    }
    const environment = [
      ...variables.filter(
        ({ name }) => name !== "LITELLM_PROXY_URL" && name !== "LITELLM_REQUEST_TAGS",
      ),
      { name: "LITELLM_REQUEST_TAGS", value: "", sensitive: false },
      { name: "LITELLM_PROXY_URL", value: gateway, sensitive: false },
    ];
    const processEnv = { ...env, LITELLM_PROXY_URL: gateway, LITELLM_PROXY_API_KEY: undefined };
    const config = yield* spec
      .configure(input.config, { binaryPath, homeDir, environment: processEnv })
      .pipe(Effect.mapError((detail) => fail(detail)));
    const resolve = yield* SpawnExecutableResolution;
    const resolved = yield* Effect.promise(async () => resolve("lite", platform, processEnv));
    const executable = resolved ? path.resolve(resolved) : "lite";
    const binary = expandHomePath(input.config.binaryPath.trim(), home);
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
      if (spec.harness === "codex" || spec.harness === "pi")
        yield* fs.makeDirectory(homeDir, { recursive: true });
      yield* fs.writeFileString(binaryPath, liteLLMShimScript(spec.harness, binary, executable));
      yield* fs.chmod(binaryPath, 0o700);
    }).pipe(Effect.mapError((cause) => fail("Could not write the LiteLLM launcher.", cause)));

    const supportsRequestTags = spec.harness !== "pi";
    const requestTags = supportsRequestTags
      ? yield* makeLiteLLMRequestTags()
      : () => Effect.succeed("");
    const cli = yield* makeLiteLLMCli({
      instanceId: input.instanceId,
      environment: processEnv,
      tokenPath: path.join(env.HOME ?? home, ".litellm", "token.json"),
      gateway,
      executable,
      enabled: input.enabled,
      ready: host.awaitServerReady ?? Effect.void,
      onSignedIn: Effect.suspend(() =>
        (instance.invalidateCaches ?? Effect.void).pipe(
          Effect.andThen(instance.snapshot.refresh),
          Effect.asVoid,
        ),
      ),
    });
    const instance: ProviderInstance = yield* driver.create({
      ...input,
      config,
      environment,
      usageAccess: Effect.succeed(false),
      launchGeneration: cli.generation,
      ...(spec.harness === "claude" && resolved && gateway
        ? {
            apiKeyHelper: `[ "$ANTHROPIC_BASE_URL" = ${quoteShell(gateway)} ] && exec ${quoteShell(executable)} --base-url ${quoteShell(gateway)} auth print-token`,
          }
        : {}),
    });
    const { consumeResetCredit: _reset, snapshot: underlying, ...providerInstance } = instance;
    const { refreshUsage: _refreshUsage, ...inner } = underlying;
    const apply = (provider: ServerProvider) =>
      applyLiteLLMStatus(provider, cli.current.value, spec);
    const snapshot = {
      ...inner,
      getSnapshot: Effect.map(inner.getSnapshot, apply),
      refresh: cli.refresh.pipe(Effect.andThen(inner.refresh), Effect.map(apply)),
      streamChanges: Stream.merge(
        inner.streamChanges.pipe(
          Stream.mapEffect((provider) =>
            cli.current.value.status === "pending"
              ? Effect.succeed(apply(provider))
              : cli.status.pipe(Effect.map(() => apply(provider))),
          ),
        ),
        SubscriptionRef.changes(cli.current).pipe(
          Stream.mapEffect(() => Effect.map(inner.getSnapshot, apply)),
        ),
      ),
    };
    const fresh = cli.status.pipe(Effect.andThen(snapshot.getSnapshot));
    const adapter = instance.orchestrationAdapter;
    const forCwd = instance.snapshotForCwd;
    return {
      ...providerInstance,
      snapshot,
      ...(forCwd ? { snapshotForCwd: (cwd: string) => forCwd(cwd).pipe(Effect.map(apply)) } : {}),
      auth: cli.auth,
      invalidateCaches: cli.invalidate.pipe(
        Effect.andThen(instance.invalidateCaches ?? Effect.void),
      ),
      textGeneration: withGatewayModels(instance.textGeneration, fresh, spec),
      orchestrationAdapter: {
        ...adapter,
        supportsRequestTags,
        getCapabilities: () => adapter.getCapabilities().pipe(Effect.map(perThreadSessions)),
        openSession: Effect.fn("LiteLLM.openSession")(function* (session) {
          yield* cli.status;
          const openedWith = yield* cli.generation;
          const current = yield* snapshot.getSnapshot;
          if (!openedWith || !current.models.length)
            return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: adapter.driver,
              providerSessionId: session.providerSessionId,
              cause: new LiteLLMGatewayError({
                detail: current.message ?? "Sign in to LiteLLM in Settings > Providers.",
              }),
            });
          const tags = yield* requestTags(session.runtimePolicy);
          const policyWithTags = (policy: ProviderAdapter.ProviderAdapterRuntimePolicy) =>
            tags
              ? {
                  ...policy,
                  launchEnvironment: { ...policy.launchEnvironment, LITELLM_REQUEST_TAGS: tags },
                }
              : policy;
          const runtime = yield* adapter.openSession({
            ...session,
            runtimePolicy: policyWithTags(session.runtimePolicy),
          });
          // Claude may spawn at turn start. Keep the original tags until the session can be replaced.
          const withTags = (turn: ProviderAdapter.ProviderAdapterTurnInput) => ({
            ...turn,
            runtimePolicy: policyWithTags(turn.runtimePolicy),
          });
          const compact = runtime.compactThread;
          return {
            ...runtime,
            providerSession: {
              ...runtime.providerSession,
              capabilities: perThreadSessions(runtime.providerSession.capabilities),
            },
            isLaunchStale: Effect.fn("LiteLLM.isLaunchStale")(function* (policy) {
              yield* cli.status;
              return (
                (yield* cli.generation) !== openedWith || (yield* requestTags(policy)) !== tags
              );
            }),
            ...(compact ? { compactThread: (turn) => compact(withTags(turn)) } : {}),
            refreshCredentials: cli.refresh.pipe(
              Effect.map((next) => next.status === "authenticated" && !!next.models?.length),
            ),
            startTurn: (turn) =>
              fresh.pipe(
                Effect.flatMap(({ models, message }) =>
                  servesRequestedModel(models, turn.modelSelection.model, spec)
                    ? runtime.startTurn(withTags(turn))
                    : new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: adapter.driver,
                        threadId: turn.threadId,
                        providerThreadId: turn.providerThread.id,
                        runId: turn.runId,
                        cause: new LiteLLMGatewayError({
                          detail:
                            message ??
                            "The LiteLLM gateway no longer serves this model. Select another model.",
                        }),
                      }),
                ),
              ),
          } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
        }),
      },
    } satisfies ProviderInstance;
  });
  return { ...driver, launchers: { ...driver.launchers, litellm: { create } } };
};
