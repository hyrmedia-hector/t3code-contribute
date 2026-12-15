import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";

import { liteLLMCallbackTarget, makeLiteLLMCli } from "./liteLLMCli.ts";
import { liteLLMShimScript } from "./liteLLMShim.ts";

it("only forwards the pasted code to the pending login's local callback", () => {
  const redirect = "http://127.0.0.1:54321/callback";
  const authorization = `https://gateway.example/authorize?redirect_uri=${encodeURIComponent(redirect)}&state=nonce`;
  const callback = "http://localhost:54321/callback?code=code&state=nonce";
  assert.equal(liteLLMCallbackTarget(authorization, callback), redirect + "?code=code&state=nonce");
  for (const invalid of [
    callback.replace("localhost", "example.com"),
    callback.replace("localhost", "user@localhost"),
    callback.replace("54321", "12345"),
    callback.replace("callback", "other"),
    callback.replace("nonce", "other"),
    callback.replace("code=code", "code="),
  ])
    assert.isUndefined(liteLLMCallbackTarget(authorization, invalid));
});

const gateway = "https://gateway.example";
const script = Effect.fnUntraced(function* (path: string, contents: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(path, contents);
  yield* fs.chmod(path, 0o700);
  return path;
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("LiteLLM CLI", () => {
  it.live("renews near expiry and stops offering models if renewal fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const tokenPath = home + "/token.json";
      const metadata = (expires_at: number) =>
        JSON.stringify({
          expires_at,
          token_endpoint: gateway + "/token",
          base_url: gateway,
        });
      const valid = metadata(4_000_000_000);
      const executable = yield* script(
        home + "/lite",
        `#!/bin/sh
case "$1" in
  version) echo 'LiteLLM Proxy CLI Version: 1.102.0' ;;
  auth)
    echo 'private-key'
    test ! -f "$HOME/revoked" || exit 1
    echo '${valid}' > "$HOME/token.json" ;;
  models) echo '[{"id":"gateway-model"},{"id":"gateway-model"}]' ;;
esac`,
      );
      const cli = yield* makeLiteLLMCli({
        instanceId: ProviderInstanceId.make("work"),
        environment: { HOME: home, LITELLM_PROXY_URL: gateway },
        gateway,
        tokenPath,
        executable,
        enabled: true,
        ready: Effect.never,
        onSignedIn: Effect.void,
      });
      assert.deepEqual(yield* cli.status, { status: "authenticated", models: ["gateway-model"] });
      const initial = yield* cli.generation;
      yield* fs.writeFileString(tokenPath, metadata(0));
      assert.equal(yield* cli.generation, initial);
      assert.equal((yield* fs.readFileString(tokenPath)).trim(), valid);
      yield* fs.writeFileString(home + "/revoked", "");
      assert.equal(yield* cli.generation, initial);
      yield* fs.writeFileString(tokenPath, metadata(0));
      assert.isUndefined(yield* cli.generation);
      assert.equal(cli.current.value.status, "unauthenticated");
      assert.notInclude(JSON.stringify(cli.current.value), "private-key");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
  );

  it.live("keeps the protocol clean and all Codex overrides before the subcommand", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const lite = yield* script(
        home + "/lite",
        `#!/bin/sh
echo 'routing banner'
shift 2
exec codex -c gateway "$@"`,
      );
      const target = yield* script(
        home + "/user's codex",
        `#!/bin/sh
printf '%s\\n' "$@"`,
      );
      const shim = yield* script(home + "/codex", liteLLMShimScript("codex", target, lite));
      const run = (...args: Array<string>) =>
        spawnAndCollect(
          shim,
          ChildProcess.make(shim, args, {
            env: { PATH: "/bin:/usr/bin", LITELLM_PROXY_URL: gateway },
          }),
        );
      assert.equal((yield* run("--version")).stdout, "--version\n");
      const app = yield* run(
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "--listen",
        "stdio://",
      );
      assert.equal(
        app.stdout,
        "-c\ngateway\n-c\nthread_unload_delay_secs=0\napp-server\n--listen\nstdio://\n",
      );
      assert.include(app.stderr, "routing banner");
      assert.equal(
        (yield* run("exec", "--", "-c", "a prompt")).stdout,
        "-c\ngateway\nexec\n--\n-c\na prompt\n",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps OpenCode config and compaction separate from the thread's header value", () =>
    Effect.gen(function* () {
      const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const lite = yield* script(
        home + "/lite",
        `#!/bin/sh
export OPENCODE_CONFIG_CONTENT='{"provider":{"litellm":{"options":{"baseURL":"https://gateway.example/v1"},"models":{"m":{"options":{}}}}}}'
exec opencode`,
      );
      const target = yield* script(
        home + "/target",
        `#!/bin/sh
printf '%s\\n' "$OPENCODE_CONFIG" "$OPENCODE_CONFIG_CONTENT"`,
      );
      const shim = yield* script(home + "/opencode", liteLLMShimScript("opencode", target, lite));
      const run = (tags: string) =>
        spawnAndCollect(
          shim,
          ChildProcess.make(shim, ["serve"], {
            env: {
              PATH: "/bin:/usr/bin",
              LITELLM_PROXY_URL: gateway,
              LITELLM_REQUEST_TAGS: tags,
              OPENCODE_CONFIG: "/custom.json",
              OPENCODE_CONFIG_CONTENT: '{"compaction":{"background":false}}',
            },
          }),
        );
      const tagged = yield* run('team:"example",env:dev');
      assert.equal(
        tagged.stdout.trim(),
        '/custom.json\n{"compaction":{"background":false},"provider":{"litellm":{"options":{"headers":{"x-litellm-tags":"{env:LITELLM_REQUEST_TAGS}"},"baseURL":"https://gateway.example/v1"},"models":{"m":{"options":{}}}}}}',
      );
      const untagged = yield* run("");
      assert.equal(untagged.code, 0);
      assert.notInclude(untagged.stdout, "x-litellm-tags");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
