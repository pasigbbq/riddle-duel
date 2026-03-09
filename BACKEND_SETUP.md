# Firebase Backend Setup (Riddle House Game)

## 1) Prerequisites

```bash
npm install -g firebase-tools
firebase login
```

## 2) Set Firebase project

Create `.firebaserc` in the project root (or copy from `.firebaserc.example`):

```json
{
  "projects": {
    "default": "your-firebase-project-id"
  }
}
```

## 3) Install dependencies and build

```bash
cd ./functions
npm install
npm run build
```

## 4) Create secrets (required)

```bash
firebase functions:secrets:set DEEPSEEK_API_KEY
firebase functions:secrets:set GAME_ESCROW_WALLET_ADDRESS
firebase functions:secrets:set SOLANA_RPC_URL
firebase functions:secrets:set BACKEND_WALLET_PRIVATE_KEY
```

Secrets should be created with your own values in Google Cloud Secret Manager. Do not commit secret values, wallet credentials, or project-specific config to the repository.

## 5) Deploy

```bash
cd .
firebase deploy --only functions
```

## 6) Main HTTP endpoints

- `createHouse`
- `joinHouse`
- `joinRandomHouse`
- `prepareDepositPayment` (returns Solana Pay URL with preset amount from house)
- `setRiddle`
- `confirmDeposit`
- `processGuess`
- `getGameSessionToken` (dev helper)
- `health`
- `handleAwardPayout` (trigger): auto-pays winner `houseDeposit * 2 * 80%` when game becomes `completed`

## 7) Firestore trigger

- `checkGameReady` (auto-starts game when both riddles validated and both deposits confirmed)

## Notes

- This public copy intentionally excludes `.firebaserc`, `local.properties`, signing keystores, `google-services.json`, build output, and dependency folders.
- Keep all private keys/API keys in Secret Manager only.
- Client should only call Cloud Functions.
- Add Firebase Auth + App Check before production release.
