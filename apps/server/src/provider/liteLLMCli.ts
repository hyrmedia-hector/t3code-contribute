import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const MIN_VERSION = "1.102.0";
const INSTALL_HINT = "Install the LiteLLM CLI with `uv tool install 'litellm[cli]'`.";
const SIGN_IN = "Sign in to LiteLLM in Settings > Providers.";
// lite rotates both tokens inside its six-minute freshness window.
const RENEWAL_WINDOW_MS = 6 * 60_000;
const decodeMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      expires_at: Schema.Number,
      base_url: Schema.String,
      token_endpoint: Schema.String,
    }),
  ),
);
const decodeModels = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.NonEmptyString }))),
);

// All instances for the same OS user share lite's rotating login.
const loginGate = Semaphore.makeUnsafe(1);

export type LiteLLMStatus =
  | { readonly status: "pending" }
  | { readonly status: "unavailable" | "unauthenticated"; readonly message: string }
  | { readonly status: "authenticated"; readonly models: ReadonlyArray<string> | undefined };

export function liteLLMCallbackTarget(authorizationUrl: string, callbackUrl: string) {
  try {
    const authorization = new URL(authorizationUrl);
    const redirect = new URL(authorization.searchParams.get("redirect_uri") ?? "");
    const callback = new URL(callbackUrl);
    const state = authorization.searchParams.get("state");
    const loopback = (host: string) => host === "127.0.0.1" || host === "localhost";
    if (
      redirect.protocol !== "http:" ||
      !loopback(redirect.hostname) ||
      !redirect.port ||
      callback.protocol !== "http:" ||
      !loopback(callback.hostname) ||
      callback.username ||
      callback.password ||
      redirect.port !== callback.port ||
      redirect.pathname !== callback.pathname ||
      !state ||
      callback.searchParams.get("state") !== state ||
      !callback.searchParams.get("code")
    )
      return undefined;
    return redirect.origin + redirect.pathname + callback.search;
  } catch {
    return undefined;
  }
}

export const makeLiteLLMCli = Effect.fn("LiteLLM.makeCli")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly environment: NodeJS.ProcessEnv;
  readonly tokenPath: string;
  readonly gateway: string;
  readonly executable: string;
  readonly enabled: boolean;
  readonly ready: Effect.Effect<void>;
  readonly onSignedIn: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const { executable, gateway, environment } = input;
  const command = (args: ReadonlyArray<string>) =>
    ChildProcess.make(executable, [...args], {
      env: environment,
      stdin: "ignore",
      forceKillAfter: "1 second",
    });
  const read = (args: ReadonlyArray<string>) =>
    spawnAndCollect(executable, command(args)).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeout("15 seconds"),
      Effect.option,
    );
  // Only lite and the harness need the key. Never capture print-token's output.
  const verify = spawner
    .spawn(
      ChildProcess.make(executable, ["auth", "print-token"], {
        env: environment,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    )
    .pipe(
      Effect.flatMap((child) => child.exitCode),
      Effect.scoped,
      Effect.timeout("15 seconds"),
      Effect.match({ onFailure: () => false, onSuccess: (code) => code === 0 }),
    );
  const expiry = fs.readFileString(input.tokenPath).pipe(
    Effect.map((text) => {
      const record = Option.getOrUndefined(decodeMetadata(text));
      return record?.base_url === gateway ? record.expires_at : undefined;
    }),
    Effect.orElseSucceed(() => undefined),
  );
  const current = yield* SubscriptionRef.make<LiteLLMStatus>({ status: "pending" });
  const check = Effect.fn("LiteLLM.check")(function* (): Effect.fn.Return<LiteLLMStatus> {
    if (!gateway)
      return {
        status: "unavailable",
        message: "Set LITELLM_PROXY_URL to your LiteLLM gateway URL.",
      };
    const version = yield* read(["version"]);
    if (Option.isNone(version))
      return { status: "unavailable", message: `LiteLLM CLI not found. ${INSTALL_HINT}` };
    const installed = /LiteLLM Proxy CLI Version:\s*v?(\d+\.\d+\.\d+)/.exec(
      version.value.stdout,
    )?.[1];
    if (!installed || compareSemverVersions(installed, MIN_VERSION) < 0)
      return {
        status: "unavailable",
        message: `LiteLLM CLI ${MIN_VERSION} or later is required. ${INSTALL_HINT}`,
      };
    if (!(yield* verify)) return { status: "unauthenticated", message: SIGN_IN };
    const listing = yield* read(["models", "list", "--format", "json"]);
    const models =
      Option.isSome(listing) && listing.value.code === 0
        ? Option.getOrUndefined(decodeModels(listing.value.stdout.trim()))
        : undefined;
    return {
      status: "authenticated",
      models: models && [...new Set(models.map((model) => model.id))],
    };
  });

  const lock = yield* Semaphore.make(1);
  let checkedAt = -Infinity;
  const probe = (force: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        if (!input.enabled || (!force && (yield* Clock.currentTimeMillis) - checkedAt < 60_000))
          return current.value;
        const result = yield* check();
        checkedAt = yield* Clock.currentTimeMillis;
        yield* SubscriptionRef.set(current, result);
        return result;
      }),
    );
  const refresh = probe(true);
  const status = probe(false);
  const renew = Effect.fn("LiteLLM.renew")(function* () {
    const expiresAt = yield* expiry;
    if (
      expiresAt === undefined ||
      expiresAt * 1000 - (yield* Clock.currentTimeMillis) > RENEWAL_WINDOW_MS
    )
      return expiresAt;
    const renewed = yield* loginGate.withPermitsIfAvailable(1)(verify.pipe(Effect.uninterruptible));
    if (Option.isNone(renewed)) return expiresAt;
    if (renewed.value) return yield* expiry;
    checkedAt = -Infinity;
    yield* SubscriptionRef.set(current, { status: "unauthenticated", message: SIGN_IN });
    return undefined;
  });
  const generation = Effect.gen(function* () {
    const expiresAt = yield* renew();
    const snapshot = current.value;
    return snapshot.status === "authenticated"
      ? `${expiresAt}:${snapshot.models?.toSorted().join("\n")}`
      : undefined;
  });
  if (input.enabled && gateway) {
    yield* input.ready.pipe(
      Effect.andThen(status),
      Effect.andThen(Effect.forever(Effect.sleep("5 minutes").pipe(Effect.andThen(renew())))),
      Effect.forkScoped,
    );
  } else if (input.enabled) {
    yield* refresh;
  }

  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: input.instanceId, operation, detail });
  const auth = yield* ProviderAuthFlow.make({
    instanceId: input.instanceId,
    credentialBinding: { owner: "provider", key: `litellm:${input.tokenPath}` },
    methods: Effect.succeed([
      {
        id: "sso",
        name: "LiteLLM SSO",
        description: "Sign in with your gateway in the browser.",
        type: "agent",
      },
    ]),
    defaultMethodId: "sso",
    authenticate: Effect.fn("LiteLLM.authenticate")(
      function* (_methodId, context) {
        if (!gateway) return yield* failure("start", "Set LITELLM_PROXY_URL before signing in.");
        // The browser belongs to the requesting client, which can be on another machine.
        const child = yield* spawner
          .spawn(
            ChildProcess.make(executable, ["login", "--pkce"], {
              env: { ...environment, BROWSER: "true" },
              stdin: "ignore",
              stderr: "ignore",
              forceKillAfter: "1 second",
            }),
          )
          .pipe(Effect.mapError(() => failure("start", INSTALL_HINT)));
        let announced = false;
        yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) => {
            const url = announced
              ? undefined
              : /Opening browser to:\s*(https?:\/\/\S+)/.exec(line)?.[1];
            if (!url) return Effect.void;
            announced = true;
            return context.setInteraction(
              { type: "browser", id: "sso", url, requiresConsent: false, acceptsCallback: true },
              undefined,
              (callbackUrl) => {
                const target = liteLLMCallbackTarget(url, callbackUrl);
                if (!target)
                  return Effect.fail(
                    failure("complete", "Paste the final localhost URL for this sign-in."),
                  );
                return http.get(target).pipe(
                  Effect.filterOrFail(
                    (response) => response.status === 200,
                    () => failure("complete", "Sign-in was refused."),
                  ),
                  Effect.timeout("5 seconds"),
                  Effect.asVoid,
                  Effect.mapError(() =>
                    failure("complete", "The LiteLLM sign-in is no longer waiting. Start again."),
                  ),
                );
              },
            );
          }),
          Effect.mapError(() => failure("start", "Could not read the LiteLLM sign-in request.")),
        );
        const code = yield* child.exitCode.pipe(Effect.orElseSucceed(() => 1));
        if (code !== 0)
          return yield* failure(
            "start",
            "LiteLLM sign-in failed. Check your gateway and try again.",
          );
        yield* context.verifying;
        if ((yield* refresh).status !== "authenticated")
          return yield* failure("verify", "LiteLLM did not store a valid key. Sign in again.");
      },
      loginGate.withPermit,
      Effect.tap(() => input.onSignedIn),
    ),
    logout: loginGate.withPermit(
      Effect.gen(function* () {
        const result = yield* read(["logout"]);
        if (
          Option.isNone(result) ||
          result.value.code !== 0 ||
          (yield* refresh).status !== "unauthenticated"
        )
          return yield* failure("logout", "LiteLLM could not sign out. Try again.");
      }),
    ),
  });
  return {
    auth: {
      ...auth,
      invalidate: (auth.invalidate ?? Effect.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            checkedAt = -Infinity;
          }),
        ),
      ),
    },
    current,
    status,
    refresh,
    generation,
    invalidate: Effect.sync(() => {
      checkedAt = -Infinity;
    }),
  };
});
