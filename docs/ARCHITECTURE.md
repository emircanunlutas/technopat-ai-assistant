# Architecture

## Overview

The extension is split into four main layers:

1. **Background service worker** — handles OpenAI requests, Firestore communication and extension-wide orchestration.
2. **Content layer** — integrates moderation controls into Technopat Sosyal / XenForo pages and coordinates editing workflows.
3. **Popup UI** — exposes extension settings and user-configurable options.
4. **Shared utilities** — contains defaults, API-key handling and title-integrity helpers used by multiple parts of the extension.

## Request flow

```text
Moderator action
      |
      v
content/content.js
      |
      +---- local validation / integrity checks
      |
      v
background/background.js
      |
      +---- background/openai.js ------> OpenAI API
      |
      +---- background/firestore.js ---> Firestore REST API
      |
      v
Result returned to content layer
      |
      v
XenForo editor / moderation UI updated
```

## Main components

### `background/background.js`

Acts as the Manifest V3 service worker and central coordinator for messages sent by the extension UI and content scripts.

### `background/openai.js`

Contains the OpenAI API integration used by AI-assisted text operations. API credentials are supplied by the user and are not hard-coded in the public repository.

### `background/firestore.js`

Provides the Firestore REST integration used for configuration, role and usage-related data.

### `content/content.js`

Contains most of the page-level workflow logic. It detects relevant XenForo / Technopat Sosyal interfaces, adds moderation controls and coordinates text-editing actions.

### `content/inject.js`

Runs in the page context where direct interaction with site-side JavaScript is required.

### `shared/titleIntegrity.js`

Protects meaning-sensitive parts of titles during AI-assisted rewriting. The integrity layer is designed to reduce unwanted changes to structures such as prices and product comparisons.

### `shared/apiKeys.js`

Handles user-supplied OpenAI API keys through Chrome extension storage.

### `popup/`

Contains the extension's configuration interface.

## Security model

The public repository intentionally excludes production Firebase configuration. `background/firebaseConfig.example.js` is provided as a template, while `background/firebaseConfig.js` is excluded through `.gitignore`.

OpenAI API keys are user-provided and stored locally by the extension. Production deployments should additionally enforce appropriate Firestore Security Rules and review all environment-specific access controls.
