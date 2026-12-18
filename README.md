# Paseo Continuity

Provider failover for [Paseo](https://paseo.sh). When an agent stops because its provider has
exhausted quota or hit a rate limit, Continuity continues the work on the next row of your
fallback chain:

- **Another model of the same provider:** the model is switched inside the same chat and the
  task resumes there. No new agent is created.
- **Another provider:** a fresh agent is created on it and receives a bounded copy of the
  conversation, so work can continue without asking the failed provider to produce a handoff.

Each transition stays in the same workspace. The successor gets a provider-prefixed title such as
`● Codex · Fix authentication`, chain labels for discovery, and a prompt containing the relevant
timeline. The old chat gets a transition card, while the **Continuity chain** workspace panel links
the related chats.

## Install

Requires Paseo 0.16.0 or later, on both the daemon and the app. Enable plugins under **Settings → Plugins**, then:

```bash
paseo plugin install npm:paseo-continuity
# or from GitHub
paseo plugin install github:keefeere/paseo-continuity
```

Plugins are trusted, unsandboxed code. Continuity runs in the Paseo daemon and can read agent
timelines and create agents in their workspaces.

## Configure

Open **Settings → Plugins → Paseo Continuity**. Turn on the providers to use and order them. Each
row has an optional model and mode. Press **+** on a row to add another row for the same provider
with a different model:

```text
pi      openai-codex/gpt-5
pi      anthropic/claude-sonnet
pi      google/gemini-pro
codex   (default model)
```

Turn on **Keep the agent's mode** to start a new agent in the failed agent's mode, such as Plan,
when the next provider has a mode with that ID. Otherwise the row's mode applies.

### Several models of one provider

Rows of the agent's own provider are tried first, in order and wrapping around, so an agent on
the second Pi row above goes to the third, then back to the first. A model that failed is left
alone for the cooldown (60 minutes for quota, 5 for rate limits). When every other model of the
provider is cooling down, the work moves to the next provider in a new agent.

The switch happens inside the same chat: Continuity changes the agent's model and sends a short
message that asks it to continue. The chat gets a card for each switch.

Limits of the in-place switch:

- **The Paseo app must be open.** The plugin API lets only the app change the model of a running
  agent, so the daemon asks the connected apps to do it. With no app connected, or when the
  provider refuses the model, the task continues in a new agent on that model instead.
- **The conversation must fit the next model.** It is switched in place only when it fills at
  most 80% of the next model's context window. Otherwise it continues in a new agent with a
  condensed handoff (written by the summary model, if you enabled one). Providers such as Pi do
  not report context windows; set **Largest conversation to switch in place** for them. If the
  first turn after a switch fails because the conversation is too long, Continuity moves it to a
  new agent on the same model.
- **Compact ahead of time** (off by default) sends `/compact` after a turn that leaves the
  conversation above that limit, while the current model still has quota. Use it with a model
  that has a much larger window than its fallbacks, such as a 1M-token model: once its quota is
  gone, no smaller model can read the conversation to compact it.

Turn off **Switch the model in the same chat** to get a new agent for every switch.

The safe defaults react only to quota and rate-limit failures, bound transferred context, redact
common secrets, skip unavailable providers, prevent duplicate successors, and stop after the
configured number of consecutive transitions.

Use `/continuity` or the Command Center action to test or trigger a transition manually.

### Composer pill

The pill shows how much quota the current provider has left (its tightest window, e.g.
`Codex 23%`). At or below the **Warn when remaining quota drops to** threshold it shows `⚠` and
suggests compacting and moving. Pressing it opens a chooser of the other providers in your chain,
each with its own remaining quota. **Compact & move** writes a condensed, redacted handoff to
`.paseo/continuity/` (self-ignored by git) and starts the chosen provider on it. Turn on **Use LLM summary**
in settings to have a separate provider/model (for example a cheap or local one) write a summary
that is placed in front of a short verbatim tail; if it fails or times out, the plain transcript
is used. If you ignore the
warning, nothing changes: automatic failover still happens when the provider actually fails.

## How it works

- Watches completed turns in the daemon, independent of the failed provider.
- Classifies quota and rate-limit errors conservatively.
- Serializes a bounded projected timeline and redacts common credential patterns.
- Selects the next ready row from the configured chain.
- For another model of the same provider: asks a connected app to set the model, then sends a
  message that resumes the task.
- For another provider: creates and starts a successor in the same workspace with chain metadata.
- Adds a transition card to the chat and exposes handoffs in a workspace panel.

Automatic transitions require a fallback provider that is configured and ready in Paseo. A
transition to another provider creates a new agent/chat because the public plugin API cannot
replace the provider of an existing agent.

## Develop

```bash
npm install
npm run typecheck
npm test
paseo plugin install "$PWD"   # first time
paseo plugin reload paseo-continuity
paseo plugin logs paseo-continuity
```

To release, bump the version and push the tag. GitHub Actions publishes to npm through trusted
publishing, and Paseo Cafe picks up the new version:

```bash
npm version patch   # or minor; commits and tags vX.Y.Z
git push --follow-tags
```

## License

MIT
