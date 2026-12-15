# Use a LiteLLM gateway

You can use your organization's LiteLLM sign-in with Claude Code, Codex, OpenCode, or Pi. Each provider instance has its own **Launch through LiteLLM** switch. The switch is off by default.

## Set up the host

Use a macOS or Linux host. Install the provider CLI and LiteLLM CLI 1.102.0 or later on the machine that runs the T3 Code server. For example, if you use `uv`, run `uv tool install 'litellm[cli]'`. Make sure the server can find `lite` on its `PATH`.

Ask your administrator for the gateway URL. The gateway must support `lite login --pkce`. You can set `LITELLM_PROXY_URL` in the server environment or enter it when you add the instance.

## Connect a provider

1. On the web or desktop, open **Settings → Providers**. Select the correct environment.
2. Select **Add provider** and choose the provider. For Codex, select **Configure manually**.
3. Turn on **Launch through LiteLLM**. Enter the gateway URL if the host does not supply it. Do not enter an API key.
4. Select **Next** and then **Continue to sign-in**. Sign in with your organization in the browser.
5. If the browser opens a localhost URL that cannot connect, copy the complete URL from the address bar. Paste it into the sign-in form in T3 Code.
6. Start a thread with the new instance and select a model from the gateway.

To change an existing instance, select it in **Settings → Providers**. Set `LITELLM_PROXY_URL` under **Environment variables** if necessary. Turn the switch on to use the gateway or off to start the provider directly. Use separate instances to keep both options available.

## Sign-in and renewal

The LiteLLM CLI stores and renews the credentials on the host. Instances that use the same LiteLLM login share the sign-in. Signing out affects all of them. If renewal fails, sign in again in **Settings → Providers**.

T3 Code replaces an idle provider process when its key or model list changes. If the gateway rejects a key before the agent starts work, T3 Code can retry the message once. Check the thread before you resend a failed message.

## Provider requirements

- **Codex** requires your own installation. Remove `-c` and `--config` from launch arguments and `T3CODE_CODEX_LAUNCH_ARGS`. T3 Code uses a separate Codex home unless you specify one.
- **OpenCode** must start on the T3 Code host. Clear **Server URL** and remove `OPENCODE_CONFIG_CONTENT` so the CLI can set the gateway configuration.
- **Pi** uses a separate agent directory for gateway models.

## Track gateway spend with request tags

When you use LiteLLM with Claude Code, Codex, or OpenCode, T3 Code sends the repository name, project name, and linked Jira issue keys to the gateway. The gateway receives these values in the `x-litellm-tags` header on agent requests. Pi, direct launches, and text generation for titles or commit messages do not use these tags.

On the web or desktop, open **Settings → Providers → Advanced**. Under **LiteLLM default request tag**, select **Custom** to replace the repository tag. Select **Off** to send only the tags you set on a thread. To stop sending all tags, also clear the thread fields.

Use **LiteLLM tags** in the composer or open the model settings on mobile. **Project** replaces the automatic project name. Enter issue keys in **Jira ticket** and a value such as `dev` in **Environment**. Use **Other tags** for values such as `team:platform`. Separate values with commas. You can set up to 16 tags on a thread. Each tag can have up to 64 characters, including its category.

Changes apply to the next message after background work ends. Forks, delegated tasks, and threads that an agent starts inherit the thread tags. A scheduled task uses its saved tags when it starts a thread. If the task uses an existing thread, edit the tags on that thread.
