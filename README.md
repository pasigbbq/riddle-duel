# Riddle Duel

Riddle Duel is a two-player wager game built with Android, Firebase, and Solana Pay. Players create or join a room, submit a single-word riddle answer, pay the room deposit, and then take turns guessing the opponent's answer. During play, a user can either guess directly or ask yes/no-style confirmation questions such as "Is it a kind of food?".

## Project Introduction

This repository contains:
- An Android client written in Kotlin.
- Firebase Cloud Functions for room flow, riddle validation, turn control, and payout handling.
- Firestore-backed game state and guess history.
- Solana Pay deposit confirmation logic.

## Privacy

This public repository does not include private keys, API keys, signing materials, local machine configuration, or project-specific backend credentials.

At runtime, the application may process room IDs, player IDs, riddle content, guess history, wallet addresses, and transaction references required for gameplay and payout verification. Secret values should be stored only in Google Cloud Secret Manager.

## Copyright

Copyright (c) 2026 Joan.

## License

No standalone open-source license file is included in this public copy yet.

Until a dedicated `LICENSE` file is added by the owner, this repository should be treated as source-available for viewing and evaluation only.

## Contact

Joan  
pasigbb@proton.me
