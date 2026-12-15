import {
  isCategorizedLiteLLMRequestTag,
  parseLiteLLMRequestTags,
  REQUEST_TAG_MAX_CHARS,
  type LiteLLMDefaultRequestTag,
} from "@t3tools/contracts";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const PROJECT_TAG_PREFIX = "project:";
const JIRA_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;
// Fit complete encoded characters within the HTTP header tag's length limit.
const requestTagFromName = (prefix: string, name: string) => {
  let tag = prefix;
  for (const character of name
    .replace(/[,\s]+/g, " ")
    .trim()
    .toWellFormed()) {
    const encoded = /^[ -~]$/.test(character) ? character : encodeURIComponent(character);
    if (tag.length + encoded.length > REQUEST_TAG_MAX_CHARS) break;
    tag += encoded;
  }
  return tag === prefix ? undefined : tag.trimEnd();
};

export function liteLLMRequestTagHeader(
  setting: LiteLLMDefaultRequestTag,
  policy: ProviderAdapterRuntimePolicy,
  repository: string,
) {
  const repoTag =
    setting.mode === "repo" && repository.length > 0 ? "repo:" + repository : undefined;
  const defaultTags =
    setting.mode === "custom"
      ? parseLiteLLMRequestTags(setting.custom)
      : repoTag === undefined
        ? []
        : [repoTag];
  const threadTags = (policy.requestTags ?? []).map((tag) =>
    (isCategorizedLiteLLMRequestTag(tag) ? tag : `${PROJECT_TAG_PREFIX}${tag}`).slice(
      0,
      REQUEST_TAG_MAX_CHARS,
    ),
  );
  const configuredTags = [...threadTags, ...defaultTags]
    .map((tag) => requestTagFromName("", tag))
    .filter((tag) => tag !== undefined);
  const projectTag =
    setting.mode !== "off" && !configuredTags.some((tag) => tag.startsWith(PROJECT_TAG_PREFIX))
      ? requestTagFromName(PROJECT_TAG_PREFIX, policy.requestTagContext?.projectTitle ?? "")
      : undefined;
  const configuredJiraTags = new Set(
    configuredTags.filter((tag) => tag.startsWith("jira:")).map((tag) => tag.toUpperCase()),
  );
  const jiraTags =
    setting.mode === "off"
      ? []
      : (policy.requestTagContext?.jiraIssueKeys ?? [])
          .map((key) => key.trim().toUpperCase())
          .filter((key) => JIRA_KEY_PATTERN.test(key))
          .map((key) => `jira:${key}`)
          .filter(
            (tag) =>
              tag.length <= REQUEST_TAG_MAX_CHARS && !configuredJiraTags.has(tag.toUpperCase()),
          );
  return [
    ...new Set([...configuredTags, ...jiraTags, ...(projectTag === undefined ? [] : [projectTag])]),
  ].join(",");
}

export const makeLiteLLMRequestTags = Effect.fn("LiteLLM.makeRequestTags")(function* () {
  const host = yield* ProviderHost.ProviderHost;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const repositoryTag = Effect.fn("LiteLLM.repositoryTag")(function* (cwd: string) {
    const git = (args: ReadonlyArray<string>) =>
      spawnAndCollect("git", ChildProcess.make("git", ["-C", cwd, ...args])).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.timeout("3 seconds"),
        Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")),
        Effect.orElseSucceed(() => ""),
      );
    const remote = parseGitRemoteRepository(yield* git(["remote", "get-url", "origin"]));
    // A worktree's folder is not the repository's; the shared git dir sits in the main checkout.
    const commonDir =
      remote === null
        ? yield* git(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        : "";
    return (
      remote?.path.split("/").at(-1) ??
      (commonDir === "" ? path.basename(cwd) : path.basename(path.dirname(commonDir)))
    );
  });
  const repositoryTags = yield* Cache.make({
    capacity: 256,
    timeToLive: "5 minutes",
    lookup: repositoryTag,
  });

  return Effect.fn("LiteLLM.requestTags")(function* (policy: ProviderAdapterRuntimePolicy) {
    const setting = yield* host.settings.get.pipe(
      Effect.map((settings) => settings.liteLLMDefaultRequestTag),
      Effect.orElseSucceed(() => ({ mode: "off" as const, custom: "" })),
    );
    const repository =
      setting.mode === "repo" && policy.cwd ? yield* Cache.get(repositoryTags, policy.cwd) : "";
    return liteLLMRequestTagHeader(setting, policy, repository);
  });
});
