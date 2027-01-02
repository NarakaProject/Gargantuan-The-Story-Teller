# Gargantuan — The Story Teller

**Your quiet, private, AI-powered storytelling desk — running entirely on your own computer.**

Gargantuan turns any world-building note into a living, interactive story. Build a universe once, drop in your characters and rules, and play through immersive chapters with an AI narrator that actually remembers where you are, respects your canon, and never steals your character's voice.

*Tersedia penuh dalam **English** dan **Bahasa Indonesia** — ganti bahasa antarmuka dengan satu klik, dan narator otomatis mengikuti bahasa yang kamu tulis.*

---

## Why Gargantuan?

- **100% Local & Private** — Everything stays on your machine: your worlds, story history, summaries, and saved keys live locally inside `data/`. No cloud accounts, no subscriptions, no tracking, and your API keys are always masked in the interface.
- **Full Bilingual Experience (EN / ID)** — Switch the entire interface between **English** and **Bahasa Indonesia** anytime. The narrator naturally writes back in whichever language you use in the story.
- **3 Built-In Free Default Providers** — Want to jump into storytelling without hunting for paid API keys? Gargantuan includes a dedicated **Default Provider** (**Provider Bawaan**) tab that manages three free community-built Gemini services right from the app — running one at a time so they never clash, with live endpoint display, one-click model check, automatic update checks, and smart retry when a response comes back empty.
- **Designed for Reading, Not Cluttered Dashboards** — Inspired by warm literary paper and soft charcoal night modes, Gargantuan keeps the spotlight on your prose across desktop, tablet, and mobile.
- **Bring Any AI You Like** — Switch effortlessly between **Default Provider**, **Gemini**, **Groq**, **OpenAI-Compatible** endpoints, **Anthropic**, or **Local Models** (Ollama / LM Studio).

---

## Highlights & Features

### Storytelling That Stays Coherent
- **Multi-Document World-Building Bible** — Organize your lore across multiple named notes (history, locations, factions, canon rules) with a one-click **Compress Lore** option to switch between **Full Lore** and **Compressed Lore**.
- **Quick Start Scenario Presets** — Save ready-to-play openings and launch a fresh adventure in a single click.
- **Pinned Scene State** — Keep the active time, location, and present characters pinned into every turn so the narrator never loses track of the room.
- **Rolling Auto-Summary** — Long campaigns stay consistent with an automatically updated summary you can edit anytime.
- **Player-First Narrator** — Built to honor your lore and continuity while leaving your character's words, actions, and choices in your hands.

### Effortless Chat & Control
- **Live Streaming Responses** — Watch scenes unfold as they're written, with a gentle thinking indicator and a working **Stop** button.
- **Rich, Comfortable Formatting** — Supports **bold**, *italic*, quotes, lists, inline highlights, and scene dividers.
- **Inline Turn Controls** — Regenerate, copy, edit (with automatic re-branching), or undo the last turn right underneath the story.
- **Quick Model Switcher** — Change providers or models mid-story from the compact pill beneath the input bar.
- **Safe Recovery** — If a request times out or fails, a clean retry banner appears and your draft message stays right where you typed it.

### Flexible Providers & Smart Keys
- **3 Free Default Providers** — One-click start, switch, stop, active address copy, and update checks from **AI Settings → Default Provider**.
- **Multiple API Keys & Smart Rotation** — Paste multiple keys at once (plain lines or labeled like `Account 1 | key`). When one key hits a rate limit, Gargantuan automatically rotates to the next — and can optionally fall back to another configured provider.
- **One-Click Model Discovery & Testing** — List available models directly from any provider and test your connection before starting a chapter.

### Clean Organization & Portability
- **Home Dashboard & World Overview** — Browse your worlds, recent stories, lore mode badge, and quick starts at a glance.
- **Sidebar Management** — Rename or delete stories right from the sidebar, and collapse the menu anytime for distraction-free reading.
- **One-Click Export & Import** — Back up or share any **World** (including all notes and presets) or individual **Story** as a portable backup file (JSON) — never containing your API keys or settings.

---

## Quick Start

1. Make sure **Node.js 22 or newer** is installed on your computer.
2. Download this repository (or clone it) and open the folder in your terminal:
   ```bash
   git clone https://github.com/NarakaProject/Gargantuan-The-Story-Teller.git
   cd Gargantuan-The-Story-Teller
   npm start
   ```
3. Open **http://127.0.0.1:4310** in your browser.
4. Open **AI Settings** in the bottom-left corner to choose a **Default Provider**, connect **Local** (Ollama / LM Studio), or paste your own API key.
5. Create a world (or explore the included sample world, *The Lantern Quay*) and start your first story.

> **Tip:** Press `Enter` to send, `Shift + Enter` for a new line, and `Esc` to close any open window.

---

## Built-In Free Default Providers & Credits

Gargantuan's **Default Provider** (**Provider Bawaan**) tab integrates with three outstanding open-source community projects. Because these are third-party projects maintained independently, they are **not bundled** inside this repository — place them in your local `service/` folder (automatically ignored by Git) to manage, update, and switch between them directly inside Gargantuan:

1. **[gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go)** by **zexadev**
   A fast Go-based Gemini web service with built-in model listing and automatic local key handling.
2. **[gemini-web2api](https://github.com/Sophomoresty/gemini-web2api)** by **Sophomoresty**
   A lightweight Python Gemini web service that's simple to run and keep up to date.
3. **[Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)** by **HanaokaYuzu**
   A clean Python wrapper for Google Gemini web features — connected to Gargantuan through a lightweight local bridge.

> **Please support their work!**
> None of the free default provider options would be possible without the authors and contributors behind these repositories. If Gargantuan's default providers save you time or help bring your stories to life, please visit their GitHub pages above, give them a **star**, report helpful issues, or support their development directly.

*Note: Free community web providers can occasionally return empty or unstable responses depending on upstream availability. Gargantuan automatically retries up to 3 times on empty replies and offers one-click switching between providers.*

---

## Privacy & Your Data

- All worlds, stories, settings, and provider keys are saved locally on your computer inside `data/`.
- Your personal `data/` and `service/` folders stay safely out of Git so your stories and credentials remain private.
- Exported World and Story files contain **only** narrative content — never API keys.

---

## License

This project is open source and licensed under the **[MIT License](LICENSE)** — Copyright (c) 2027 **NarakaProject**.

Third-party projects referenced in the **Built-In Free Default Providers** section remain governed by their own respective licenses.
