<div align="center">

<img src="assets/banner.svg" alt="Gargantuan: The Story Teller banner" width="100%" />

# Gargantuan: The Story Teller

**A quiet, local-first AI storytelling app that runs on your own computer.**

<p>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-2c5b4e?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22 or newer" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-8c6229?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Dependencies-Zero-3d4450?style=flat-square" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/Storage-100%25%20Local-2c5b4e?style=flat-square" alt="100 percent local storage" />
  <img src="https://img.shields.io/badge/Languages-English%20%7C%20Indonesia-8c6229?style=flat-square" alt="English and Bahasa Indonesia" />
</p>

<p>
  <strong>English</strong> | <a href="README.id.md">Bahasa Indonesia</a>
</p>

</div>

---

Gargantuan turns your world-building notes into interactive stories you can play chapter by chapter. You write the setting, characters, and rules once. An AI narrator responds inside that world, keeps track of the current scene, and leaves your character's words and decisions to you.

## What stands out

- **Full local ownership.** Every world, story, summary, and saved key stays inside the `data/` folder on your computer. There are no cloud accounts, no subscriptions, and no tracking. Saved API keys are masked in the interface and stay hidden from your browser.
- **Built for English and Bahasa Indonesia.** Switch the full interface between English and Bahasa Indonesia with one click. The narrator writes back in whichever language you use in the story.
- **Three free default providers built in.** Open **AI Settings**, pick **Default Provider**, and manage three free community Gemini services from one panel. Gargantuan keeps only one active at a time so ports never collide, shows the live endpoint with a copy button, checks upstream repos for updates, and retries up to three times if a reply comes back empty.
- **Bring any provider you prefer.** Use **Default Provider**, **Gemini**, **Groq**, **OpenAI-Compatible** endpoints, **Anthropic**, or **Local** models through Ollama and LM Studio.
- **Made for long reading sessions.** Warm paper light mode and soft charcoal dark mode match the scrollbar, typography, and spacing to long-form prose on desktop, tablet, and mobile.

## Core features

### Worlds and continuity
- **Multi-document world bible:** keep history, locations, factions, and rules in separate named notes inside each world.
- **Brief world descriptions:** write a short premise for each world card or generate one with AI from your lore notes, keeping raw rule sheets off the home screen.
- **World cover banners:** generate landscape cover banners with Cloudflare Workers AI (FLUX.1 schnell and SDXL included, free tier available) using a custom prompt or an AI-written visual prompt from your lore. Banners are stored locally inside `data/assets/worlds/` and displayed across the home cards and world overview.
- **Compress lore toggle:** condense long notes into a tighter reference and switch between **Full Lore** and **Compressed Lore** anytime.
- **Quick start presets:** save opening setups and launch a fresh story with one click.
- **Pinned scene state:** lock the active time, location, and present characters into every prompt so the narrator stays grounded in the scene.
- **Rolling auto-summary:** long stories maintain an editable summary that carries earlier events forward.
- **Player-first narration:** the built-in narrator prompt follows your lore and never takes over your character's speech, actions, or thoughts.

### Playing a story
- **Streaming replies:** text appears progressively with a subtle thinking indicator and a working **Stop** button.
- **Clean prose formatting:** bold, italic, quotes, lists, inline highlights, and horizontal dividers render as you read.
- **Per-turn controls:** regenerate, copy, edit (re-branching from that turn), or undo the last turn right beneath the latest reply.
- **Quick model switcher:** change your active provider or model from the compact pill under the message box without opening settings.
- **Safe failure recovery:** timeouts and provider errors show a retry banner while your draft text stays intact in the input box.

### Providers, organization, and backups
- **Multiple API keys with rotation:** paste raw keys or labeled lines like `Account 1 | key`. When one key hits a rate limit, Gargantuan moves to the next key and can fall back to another configured provider.
- **Live model discovery:** load available models and test your connection directly from AI Settings.
- **Home dashboard and world overview:** browse worlds, recent stories, active lore mode, and quick starts at a glance.
- **Sidebar story management:** rename or delete stories inline, and collapse the sidebar when you want full-width reading.
- **Portable JSON export and import:** back up or share any world (including its notes, presets, and cover banner) or individual story in one click. Exported files never contain API keys or settings.

## Quick start

1. Install **Node.js 22 or newer**.
2. Clone the repository and start the app:
   ```bash
   git clone https://github.com/NarakaProject/Gargantuan-The-Story-Teller.git
   cd Gargantuan-The-Story-Teller
   npm start
   ```
3. Open **http://127.0.0.1:4310** in your browser.
4. Click **AI Settings** at the bottom-left to pick a **Default Provider**, connect **Local** (Ollama / LM Studio), or add your own API key.
5. Open the included sample world (*The Lantern Quay*) or create your own world and start a story.

Shortcuts: `Enter` sends a message, `Shift + Enter` adds a new line, and `Esc` closes any open window.

## Free default providers and credits

The **Default Provider** tab works with three open-source community repositories. Those third-party projects are not bundled inside this repository. Place them in your local `service/` folder (excluded from Git) to start, switch, check, and update them directly inside Gargantuan:

1. **[gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go)** by **zexadev**: a fast Go-based Gemini web service with built-in model listing and automatic local key handling.
2. **[gemini-web2api](https://github.com/Sophomoresty/gemini-web2api)** by **Sophomoresty**: a lightweight Python Gemini web service that is easy to run and update.
3. **[Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)** by **HanaokaYuzu**: a Python wrapper for Google Gemini web features, wired into Gargantuan through a lightweight local bridge.

Please support their work. Visit the links above, give their repositories a star, share useful bug reports, and support their maintainers if these providers help your stories.

Free web-based providers can occasionally return empty or unstable responses depending on upstream availability. Gargantuan retries empty replies up to three times and lets you switch to another provider in one click.

## Privacy and license

All worlds, stories, settings, and keys live locally inside `data/`. Both `data/` and `service/` stay outside Git so your personal stories and credentials never leave your computer when you push code.

Gargantuan is open source under the **[MIT License](LICENSE)**, Copyright (c) 2027 **NarakaProject**. The three third-party repositories listed above remain under their own respective licenses.
