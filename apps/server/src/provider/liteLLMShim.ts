export type LiteLLMHarness = "claude" | "codex" | "opencode" | "pi";

export const quoteShell = (value: string) =>
  /^[a-zA-Z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

// Codex ignores the provider overrides lite prepends if another -c follows the
// subcommand. Move T3's app-server and exec overrides ahead of it as well.
const codexArgs = `
if [[ $1 == app-server || $1 == exec ]]; then
  config=()
  args=()
  while (( $# )); do
    case "$1" in
      --) args+=("$@"); break ;;
      -c|--config) config+=("$1" "$2"); shift 2 ;;
      *) args+=("$1"); shift ;;
    esac
  done
  set -- "\${config[@]}" "\${args[@]}"
fi`;

// OpenCode ignores lite's provider if inline config is already set. Restore
// the server's compaction policy after lite has generated the provider.
const openCodeArgs = `
if [ "\${OPENCODE_CONFIG_CONTENT-}" = '{"compaction":{"background":false}}' ]; then
  export T3_LITE_NO_COMPACTION=1
fi
unset OPENCODE_CONFIG_CONTENT`;
const openCodeConfig = `
  [ -n "\${OPENCODE_CONFIG_CONTENT-}" ] || exit 1
  if [ -n "\${T3_LITE_NO_COMPACTION-}" ]; then
    export OPENCODE_CONFIG_CONTENT='{"compaction":{"background":false},'"\${OPENCODE_CONFIG_CONTENT#\\{}"
    unset T3_LITE_NO_COMPACTION
  fi`;

// Set headers on the final harness. The gateway CLI uses stdout and may change the environment.
const tagHeaders = {
  claude: `if [ -n "\${LITELLM_REQUEST_TAGS-}" ]; then
    export ANTHROPIC_CUSTOM_HEADERS="x-litellm-tags: $LITELLM_REQUEST_TAGS\${ANTHROPIC_CUSTOM_HEADERS:+
$ANTHROPIC_CUSTOM_HEADERS}"
  fi`,
  codex: `if [ -n "\${LITELLM_REQUEST_TAGS-}" ]; then
    set -- -c 'model_providers.litellm.env_http_headers={"x-litellm-tags"="LITELLM_REQUEST_TAGS"}' "$@"
  fi`,
  // lite emits the provider's options before its model map. Insert a static env reference
  // there so the user's OPENCODE_CONFIG stays in effect and no tag becomes JSON syntax.
  opencode: `if [ -n "\${LITELLM_REQUEST_TAGS-}" ]; then
    options='"options":{'
    prefix=\${OPENCODE_CONFIG_CONTENT%%"$options"*}
    [ "$prefix" != "$OPENCODE_CONFIG_CONTENT" ] || exit 1
    export OPENCODE_CONFIG_CONTENT="$prefix$options"'"headers":{"x-litellm-tags":"{env:LITELLM_REQUEST_TAGS}"},'"\${OPENCODE_CONFIG_CONTENT#*"$options"}"
  fi`,
  pi: "",
};

// lite prints a banner to stdout before it execs the harness. Save the protocol
// pipe on fd 3 and restore it when lite finds this script on its temporary PATH.
export function liteLLMShimScript(harness: LiteLLMHarness, binary: string, lite: string) {
  const target = quoteShell(binary || harness);
  return `#!${harness === "codex" ? "/bin/bash" : "/bin/sh"}
set -e
if [ -n "\${T3_LITE_PATH-}" ] && [ "$PATH" = "\${0%/*}:$T3_LITE_PATH" ]; then
  export PATH="$T3_LITE_PATH"
  unset T3_LITE_PATH
  ${harness === "codex" ? "if ! ( : >&3 ) 2>/dev/null; then exec " + target + ' "$@"; fi' : ""}
  ${harness === "opencode" ? openCodeConfig : ""}
  ${tagHeaders[harness]}
  exec ${target} "$@" >&3 3>&-
fi
if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then exec ${target} "$@"; fi
[ -n "\${LITELLM_PROXY_URL-}" ] || exit 1
unset LITELLM_PROXY_API_KEY
${harness === "codex" ? codexArgs : harness === "opencode" ? openCodeArgs : ""}
export T3_LITE_PATH="$PATH"
export PATH="\${0%/*}:$PATH"
exec ${quoteShell(lite)} ${harness} -- "$@" 3>&1 >&2
`;
}
