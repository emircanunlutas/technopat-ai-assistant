# Technopat Sosyal AI Assistant

AI-powered moderation assistant built as a Chrome Manifest V3 extension for Technopat Sosyal / XenForo moderation workflows.

The project focuses on reducing repetitive moderator work while preserving meaning-sensitive details in user content. It integrates the OpenAI API for text operations and Firestore REST endpoints for configuration, role and usage controls.

> Current public version: **v1.2.8**

## Highlights

- AI-assisted title generation and title rewriting
- Main-content and information-box text correction
- One-command multi-field correction with `Alt+T`
- OpenAI API integration with task-specific model settings
- Integrity checks for meaning-sensitive title elements such as prices and comparison structures
- XenForo / Technopat Sosyal page integration through content scripts
- Firestore REST integration for configuration, role and usage controls
- Chrome Manifest V3 service-worker architecture
- Local storage for user-provided OpenAI API keys

## Tech stack

- JavaScript
- Chrome Extensions — Manifest V3
- OpenAI API
- Firestore REST API
- HTML / CSS
- XenForo front-end integration

## Architecture

```text
background/   Service worker, OpenAI and Firestore integration
content/      Page integration, injected UI and moderation workflow logic
popup/        Extension settings interface
shared/       Shared defaults, API-key handling and title-integrity helpers
icons/        Extension assets
manifest.json Chrome Manifest V3 definition
```

For a more detailed overview, see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Installation

1. Clone the repository or download it as a ZIP.
2. Copy `background/firebaseConfig.example.js` to `background/firebaseConfig.js`.
3. Add your own Firebase Web App configuration to that file.
4. Open `chrome://extensions` in Chrome.
5. Enable **Developer mode**.
6. Choose **Load unpacked** and select the project directory.
7. Add your own OpenAI API key from the extension interface.

## Security notes

- No production OpenAI API key is committed to the repository.
- User-provided OpenAI keys are stored in the extension's local Chrome storage.
- `background/firebaseConfig.js` is excluded from Git; only an example configuration is public.
- A Firebase Web API key is not a server-side secret by itself, but Firestore Security Rules still need to be configured correctly.
- The public build has the local full-access / usage-limit override disabled by default.

See [`SECURITY.md`](SECURITY.md) for additional notes.

## Public-release checklist

- [x] Production Firebase configuration removed
- [x] Source scanned for embedded OpenAI / Firebase key patterns
- [x] `firebaseConfig.js` excluded from Git
- [x] Local full-access override disabled in the public build
- [ ] Firestore Security Rules should be reviewed for each production deployment
- [ ] Current UI screenshots can be added to the repository

## About this repository

This repository contains an independently developed moderation helper. It does not claim to be an official Technopat product. Site-specific integrations should only be used within the relevant platform's rules and with appropriate authorization.

## Developer

**Emir Can Ünlütaş**

---

## Türkçe

Technopat Sosyal moderasyon iş akışlarını hızlandırmak için geliştirilmiş, Chrome Manifest V3 tabanlı yapay zekâ destekli moderasyon yardımcı eklentisidir.

Başlık üretme/düzeltme, ana metin ve bilgi kutucuğu düzenleme, tek komutla toplu düzeltme, OpenAI API entegrasyonu, anlam taşıyan başlık öğelerini korumaya yönelik doğrulama katmanı ve Firestore tabanlı rol/kullanım kontrolleri içerir.
