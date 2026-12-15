import type { ClaudeSettings, CodexSettings } from "@t3tools/contracts";
import type { OpenCodeSettings } from "@t3tools/provider-opencode/settings";
import type { PiSettings } from "@t3tools/provider-pi/settings";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { codexModelFamily } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import { claudeGatewayModelSlug } from "./ClaudeModelCatalog.ts";
import { DEFAULT_CLAUDE_MODEL_CAPABILITIES } from "./ClaudeProvider.ts";
import { resolveCodexLaunchArgs } from "./codexLaunchArgs.ts";
import type { LiteLLMLauncherSpec } from "./liteLLM.ts";

export const LITELLM_CODEX: LiteLLMLauncherSpec<CodexSettings> = {
  harness: "codex",
  configure: (config, launch) => {
    if (config.setupMode === "managed")
      return Effect.fail("A T3-managed Codex cannot run through LiteLLM.");
    const args = tokenizeCliArgs(resolveCodexLaunchArgs(config.launchArgs, launch.environment));
    if (args.some((arg) => /^(-c|--config(?:=|$))/.test(arg))) {
      return Effect.fail(
        "Remove -c/--config from Launch arguments and T3CODE_CODEX_LAUNCH_ARGS to run Codex through LiteLLM.",
      );
    }
    return Effect.succeed({
      ...config,
      binaryPath: launch.binaryPath,
      homePath: config.homePath || launch.homeDir,
    });
  },
  servesModel: (model, requested) => !model.isCustom && codexModelFamily(model.slug) === requested,
};

export const LITELLM_CLAUDE: LiteLLMLauncherSpec<ClaudeSettings> = {
  harness: "claude",
  configure: (config, launch) => Effect.succeed({ ...config, binaryPath: launch.binaryPath }),
  gatewayModelCapabilities: DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  gatewayModelSlug: claudeGatewayModelSlug,
};

export const LITELLM_OPENCODE: LiteLLMLauncherSpec<OpenCodeSettings> = {
  harness: "opencode",
  configure: (config, launch) => {
    if (config.serverUrl.trim())
      return Effect.fail("Clear Server URL. LiteLLM can only route an OpenCode server T3 starts.");
    const inline = launch.environment.OPENCODE_CONFIG_CONTENT?.trim();
    if (inline && inline !== "{}")
      return Effect.fail("Remove OPENCODE_CONFIG_CONTENT so LiteLLM can configure the gateway.");
    return Effect.succeed({ ...config, binaryPath: launch.binaryPath });
  },
  modelPrefix: "litellm/",
};

export const LITELLM_PI: LiteLLMLauncherSpec<PiSettings> = {
  harness: "pi",
  configure: (config, launch) => Effect.succeed({ ...config, binaryPath: launch.binaryPath }),
  modelPrefix: "litellm/",
};
