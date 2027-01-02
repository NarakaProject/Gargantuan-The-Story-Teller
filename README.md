<div align="center">

<img src="assets/banner.svg" alt="Gargantuan: The Story Teller banner" width="100%" />

# Gargantuan: The Story Teller

**Write your world once. Play inside it chapter by chapter, right on your own computer.**

<p>
  <a href="https://github.com/NarakaProject/Gargantuan-The-Story-Teller/releases/tag/v2.1.0"><img src="https://img.shields.io/badge/Version-v2.1.0-2c5b4e?style=flat-square" alt="Version v2.1.0" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-2c5b4e?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22 or newer" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-8c6229?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Dependencies-Zero-3d4450?style=flat-square" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/Storage-Local--first-2c5b4e?style=flat-square" alt="Local-first storage" />
  <img src="https://img.shields.io/badge/Languages-English%20%7C%20Indonesia-8c6229?style=flat-square" alt="English and Bahasa Indonesia" />
</p>

<p>
  <strong>English</strong> | <a href="README.id.md">Bahasa Indonesia</a>
</p>

</div>

---

Gargantuan is a quiet, local-first AI storytelling app built for long-running worlds and calm reading sessions. You organize your setting, characters, and rules in one workspace, choose the AI provider you want to run, and play through scenes where your character's words and choices always remain yours.

There are no Gargantuan accounts, no subscriptions, and no runtime dependencies. It runs from a single Node.js server on your machine in either English or Bahasa Indonesia.

## Inside the app

<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshot/02-story-interface.png" alt="Story reading interface" width="100%" /><br />
      <sub><strong>Story interface:</strong> streaming prose, per-turn controls, and quick model switcher.</sub>
    </td>
    <td width="50%" align="center">
      <img src="screenshot/01-world-overview.png" alt="World overview screen" width="100%" /><br />
      <sub><strong>World overview:</strong> cover banner, brief premise, tabbed lore notes, and quick starts.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshot/03-world-editor.png" alt="Edit World modal showing Scenario Presets tab" width="100%" /><br />
      <sub><strong>World editor:</strong> 3-tab layout separating overview, lore, and scenario presets.</sub>
    </td>
    <td width="50%" align="center">
      <img src="screenshot/04-ai-settings.png" alt="AI Settings modal" width="100%" /><br />
      <sub><strong>AI Settings:</strong> masked API keys, live model list, and provider fallback controls.</sub>
    </td>
  </tr>
</table>

## From worldbuilding to storytelling

1. **Build your world.** Keep history, factions, characters, and rules as separate named notes inside a single workspace.
2. **Choose your starting point.** Pick a saved scenario preset for one-click openings, or launch a blank story anytime.
3. **Choose your narrator.** Connect a cloud API, a local model via Ollama or LM Studio, or one of three community Gemini services.
4. **Play your story.** Read streaming replies with clean typography, switch models mid-story, and stay in control of your character.
5. **Continue anytime.** Rolling summaries, locked scene context, and local JSON files keep your campaign ready whenever you return.

## Core features

### Worlds and continuity
- **Multi-document world bible:** separate locations, timelines, characters, and rules into named tabs inside each world.
- **Brief world descriptions:** keep raw rule sheets off the home screen by writing a short premise or generating one with AI.
- **Cover banners:** create landscape banners via Cloudflare Workers AI (FLUX.1 schnell and SDXL included) from your own prompt or a text prompt drafted from your lore.
- **Full or Compressed Lore:** condense large notes into a tighter reference and toggle between **Full Lore** and **Compressed Lore** anytime.
- **Locked scene context:** pin the current time, location, and present characters so the narrator stays grounded in the scene.
- **Rolling summary:** long stories maintain an editable summary that carries earlier events forward without losing continuity.

### Reading and session flow
- **Streaming replies:** text appears as it generates with a thinking indicator, a working **Stop** button, and safe retry banners that preserve your draft on error.
- **Clean prose formatting:** bold, italic, blockquotes, lists, inline code, and scene dividers render comfortably in both warm paper light mode and soft charcoal dark mode.
- **Per-turn actions:** regenerate, copy, edit (re-branching from that turn), or undo right beneath the latest reply.
- **Quick model switcher:** change provider or model from the compact pill beneath the message box without opening settings.
- **Player-first narrator rules:** built-in instructions follow your lore and never speak, act, or decide for your character.
- **Portable backups:** rename or delete stories from the sidebar, collapse the sidebar for wider reading, and export or import worlds (including notes, presets, and cover banner) or stories as JSON.

## Supported providers

| Provider | Connection type | What you need | Notes |
| --- | --- | --- | --- |
| **Community Provider Hub** | Local bridge to web service | Third-party repo in `service/` + Gemini cookies | Three free community options managed one at a time |
| **Gemini** | Cloud API | Gemini API key | Multi-key rotation and live model list |
| **Groq** | Cloud API | Groq API key | Fast inference with rotation and provider fallback |
| **OpenAI-Compatible** | Cloud or custom API | Base URL + API key | Works with OpenAI, OpenRouter, and compatible APIs |
| **Anthropic** | Cloud API | Anthropic API key | Native Messages API support |
| **Local (Ollama / LM Studio)** | Local inference | Local server + downloaded model | Story context stays on your computer |
| **Cloudflare Workers AI** | Cloud image API | Account ID + API token | Optional, used only for world cover banners |

For cloud providers, paste raw keys or labeled lines like `Account 1 | key`. When one key hits a rate limit, Gargantuan rotates to the next key and can trigger provider fallback if enabled.

## Community Provider Hub

The **Default Provider** tab acts as a simple control hub for three open-source community Gemini projects. It starts only one service at a time so local ports do not collide, displays the live endpoint with a copy button, checks upstream repositories for updates, syncs cookies from one form, and retries up to three times when a reply comes back empty.

> These three integrations are **third-party community projects, not official Gargantuan services**. They are not bundled in this repository. Their availability, stability, and rate limits depend entirely on their upstream maintainers and Google's web behavior.

To use them, place the repositories inside your local `service/` folder (ignored by Git):

1. **[gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go)** by **zexadev**: Go-based Gemini web service with model listing and local key handling.
2. **[gemini-web2api](https://github.com/Sophomoresty/gemini-web2api)** by **Sophomoresty**: lightweight Python Gemini web service.
3. **[Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)** by **HanaokaYuzu**: Python wrapper for Gemini web features, connected through a small local bridge.

Please support their work by starring their repositories, reporting useful bugs, and following updates from their maintainers.

## Quick start

### Before you start
- **Node.js 22 or newer** is required.
- **Internet access** is needed when using cloud providers or the Community Provider Hub.
- **Ollama or LM Studio** must be installed separately with at least one downloaded model if you want fully local inference.

### Run locally

1. Clone the repository and start the server:
   ```bash
   git clone https://github.com/NarakaProject/Gargantuan-The-Story-Teller.git
   cd Gargantuan-The-Story-Teller
   npm start
   ```
2. Open **http://127.0.0.1:4310** in your browser.
3. Click **AI Settings** at the bottom-left to configure a cloud API key, connect a **Local** server, or select a service in **Default Provider**.
4. Open the sample world (*The Lantern Quay*) or create your own world to start playing.

Keyboard shortcuts: `Enter` sends a message, `Shift + Enter` adds a new line, and `Esc` closes any open modal.

## Privacy and license

Gargantuan is **local-first in storage**, not cloud-hosted:

- All worlds, stories, summaries, banners, and settings stay inside the local `data/` folder.
- You do not need a Gargantuan account, and there is no Gargantuan cloud backend or tracking.
- **Inference depends on your chosen provider.** When you select a remote provider (Gemini, Groq, OpenAI-Compatible, Anthropic, Cloudflare Workers AI, or a community web service), the prompt and relevant story context are sent to that provider. For fully local inference, use Ollama or LM Studio.
- Saved API keys are masked in the interface and are never returned to the browser in plaintext.
- Both `data/` and `service/` are excluded from Git so private stories and credentials stay out of commits.

Gargantuan is open source under the **[MIT License](LICENSE)**, Copyright (c) 2027 **NarakaProject**. The third-party repositories credited above remain under their own respective licenses.
