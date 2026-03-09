import * as admin from "firebase-admin";
import {FieldValue, Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {defineSecret} from "firebase-functions/params";
import {onDocumentUpdated} from "firebase-functions/v2/firestore";
import {onRequest} from "firebase-functions/v2/https";
import bs58 from "bs58";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  ParsedTransactionWithMeta,
  PublicKey,
  sendAndConfirmTransaction,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";

admin.initializeApp();
const db = admin.firestore();

const deepSeekApiKey = defineSecret("DEEPSEEK_API_KEY");
const gameEscrowWalletAddress = defineSecret("GAME_ESCROW_WALLET_ADDRESS");
const solanaRpcUrl = defineSecret("SOLANA_RPC_URL");
const backendWalletPrivateKey = defineSecret("BACKEND_WALLET_PRIVATE_KEY");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const HOUSE_COLLECTION = "houses";
const GUESS_SUBCOLLECTION = "guesses";
const SHORT_ID_LENGTH = 5;
const SHORT_ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const DEFAULT_DEPOSIT_SOL = 0.1;
const MIN_DEPOSIT_SOL = 0.001;
const MAX_DEPOSIT_SOL = 100;
const AWARD_PERCENT = 0.8;

type HouseStatus =
  | "waiting_for_player_2"
  | "awaiting_prerequisites"
  | "in_progress"
  | "completed"
  | "cancelled";

interface HouseDoc {
  status: HouseStatus;
  player1Id: string;
  player2Id?: string;
  player1SolanaAddress?: string;
  player2SolanaAddress?: string;
  player1DepositReference?: string;
  player2DepositReference?: string;
  player1Riddle?: string;
  player2Riddle?: string;
  player1RiddleStatus: "pending" | "validated" | "rejected";
  player2RiddleStatus: "pending" | "validated" | "rejected";
  depositAmountSol: number;
  depositAmountLamports: number;
  player1DepositConfirmed: boolean;
  player2DepositConfirmed: boolean;
  currentTurnPlayerId?: string;
  winnerId?: string;
  awardTransactionId?: string;
  awardStatus?: "pending" | "processing" | "paid" | "failed";
  awardError?: string;
  createdAt: FirebaseFirestore.FieldValue | Timestamp;
  lastUpdatedAt: FirebaseFirestore.FieldValue | Timestamp;
}

function writeCors(res: {set: (arg0: {[key: string]: string}) => void}) {
  res.set(corsHeaders);
}

function handleCorsAndMethod(reqMethod: string, res: any): boolean {
  if (reqMethod.toUpperCase() === "OPTIONS") {
    res.status(204).send("");
    return true;
  }
  if (reqMethod !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return true;
  }
  return false;
}

function toNonEmptyString(value: unknown): string {
  return String(value ?? "").trim();
}

function normalizeShortAlphaId(value: unknown): string {
  const raw = toNonEmptyString(value);
  if (/^[A-Za-z]{5}$/.test(raw)) {
    return raw.toUpperCase();
  }
  return "";
}

function randomShortAlphaId(): string {
  let out = "";
  for (let i = 0; i < SHORT_ID_LENGTH; i += 1) {
    const idx = Math.floor(Math.random() * SHORT_ID_ALPHABET.length);
    out += SHORT_ID_ALPHABET[idx];
  }
  return out;
}

async function createHouseWithShortId(house: HouseDoc): Promise<FirebaseFirestore.DocumentReference> {
  for (let i = 0; i < 20; i += 1) {
    const houseId = randomShortAlphaId();
    const ref = db.collection(HOUSE_COLLECTION).doc(houseId);
    try {
      await ref.create(house);
      return ref;
    } catch (error: unknown) {
      const code = (error as {code?: string | number})?.code;
      if (code === 6 || code === "already-exists") {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Failed to allocate unique short houseId");
}

function parseDepositSol(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error("depositAmountSol must be a number");
  }
  if (value < MIN_DEPOSIT_SOL || value > MAX_DEPOSIT_SOL) {
    throw new Error(`depositAmountSol must be between ${MIN_DEPOSIT_SOL} and ${MAX_DEPOSIT_SOL}`);
  }
  return Math.round(value * 1_000_000_000) / 1_000_000_000;
}

function getDepositLamports(house: HouseDoc): number {
  if (Number.isFinite(house.depositAmountSol) && house.depositAmountSol > 0) {
    return Math.floor(house.depositAmountSol * LAMPORTS_PER_SOL);
  }
  if (Number.isFinite(house.depositAmountLamports) && house.depositAmountLamports > 0) {
    return Math.floor(house.depositAmountLamports);
  }
  return Math.floor(DEFAULT_DEPOSIT_SOL * LAMPORTS_PER_SOL);
}

function getAwardLamports(house: HouseDoc): number {
  return Math.floor(getDepositLamports(house) * 2 * AWARD_PERCENT);
}

function isDeepSeekMeaningful(result: string): boolean {
  const normalized = result.trim().toLowerCase().replace(/[^a-z_]/g, "");
  return normalized === "meaningful";
}

function isDeepSeekCorrect(result: string): boolean {
  const normalized = result.trim().toLowerCase().replace(/[^a-z_]/g, "");
  return normalized === "correct";
}

function isDeepSeekYes(result: string): boolean {
  const normalized = result.trim().toLowerCase().replace(/[^a-z]/g, "");
  return normalized === "yes";
}

function isSingleWord(text: string): boolean {
  const tokens = text
    .trim()
    .split(/[\s,，;；.!?！？、]+/)
    .filter((t) => t.length > 0);
  return tokens.length === 1;
}

function looksLikeYesNoQuestion(text: string): boolean {
  const q = text.trim().toLowerCase();
  return (
    q.endsWith("?") ||
    q.endsWith("？") ||
    q.startsWith("is ") ||
    q.startsWith("are ") ||
    q.startsWith("does ") ||
    q.startsWith("do ") ||
    q.startsWith("can ") ||
    q.startsWith("will ") ||
    q.startsWith("是否")
  );
}

async function askDeepSeek(secret: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const response = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "deepseek-chat",
      temperature: 0,
      messages: [
        {role: "system", content: systemPrompt},
        {role: "user", content: userPrompt},
      ],
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`DeepSeek API failed: ${response.status} ${err}`);
  }

  const json = await response.json() as {
    choices?: Array<{message?: {content?: string}}>;
  };

  return (json.choices?.[0]?.message?.content ?? "").trim().toLowerCase();
}

function getHouseRef(houseId: string) {
  return db.collection(HOUSE_COLLECTION).doc(houseId);
}

async function tryStartGameIfReady(houseId: string): Promise<void> {
  const houseRef = getHouseRef(houseId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(houseRef);
    if (!snap.exists) return;

    const house = snap.data() as HouseDoc;
    if (house.status === "in_progress" || house.status === "completed") return;

    const ready =
      house.player1RiddleStatus === "validated" &&
      house.player2RiddleStatus === "validated" &&
      house.player1DepositConfirmed &&
      house.player2DepositConfirmed &&
      !!house.player1Id &&
      !!house.player2Id;

    if (!ready) return;

    tx.update(houseRef, {
      status: "in_progress",
      currentTurnPlayerId: house.player1Id,
      lastUpdatedAt: FieldValue.serverTimestamp(),
    });
  });
}

function assertPlayerInHouse(house: HouseDoc, playerId: string): "player1" | "player2" | null {
  if (house.player1Id === playerId) return "player1";
  if (house.player2Id === playerId) return "player2";
  return null;
}

function getOtherPlayerId(house: HouseDoc, playerId: string): string | null {
  if (house.player1Id === playerId) return house.player2Id ?? null;
  if (house.player2Id === playerId) return house.player1Id;
  return null;
}

async function getParsedTransactionOrThrow(signature: string, rpcUrl: string): Promise<ParsedTransactionWithMeta> {
  const connection = new Connection(rpcUrl, "confirmed");
  const tx = await connection.getParsedTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  if (!tx) {
    throw new Error("Transaction not found on-chain");
  }
  return tx;
}

function findDepositSenderAddress(
  tx: ParsedTransactionWithMeta,
  toAddress: string,
  minLamports: number
): string | null {
  for (const instruction of tx.transaction.message.instructions as Array<any>) {
    if (instruction.program !== "system") continue;
    if (instruction.parsed?.type !== "transfer") continue;

    const info = instruction.parsed?.info;
    const source = String(info?.source ?? "");
    const destination = String(info?.destination ?? "");
    const lamports = Number(info?.lamports ?? 0);

    if (
      destination === toAddress &&
      Number.isFinite(lamports) &&
      lamports >= minLamports &&
      source
    ) {
      return source;
    }
  }
  return null;
}

function txHasReference(tx: ParsedTransactionWithMeta, reference: string): boolean {
  const keys = tx.transaction.message.accountKeys as Array<any>;
  return keys.some((k) => {
    const key = typeof k === "string" ? k : (k?.pubkey?.toString?.() ?? k?.pubkey ?? "");
    return String(key) === reference;
  });
}

function parseBackendSigner(secretValue: string): Keypair {
  const raw = secretValue.trim();
  if (!raw) {
    throw new Error("BACKEND_WALLET_PRIVATE_KEY is empty");
  }

  if (raw.startsWith("[")) {
    const arr = JSON.parse(raw) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  }

  const decoded = bs58.decode(raw);
  return Keypair.fromSecretKey(Uint8Array.from(decoded));
}

function getWinnerAddress(house: HouseDoc): string {
  if (!house.winnerId) {
    throw new Error("winnerId missing");
  }
  if (house.winnerId === house.player1Id && house.player1SolanaAddress) {
    return house.player1SolanaAddress;
  }
  if (house.winnerId === house.player2Id && house.player2SolanaAddress) {
    return house.player2SolanaAddress;
  }
  throw new Error("winner Solana address not found");
}

export const createHouse = onRequest(
  {region: "asia-southeast1"},
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const playerId = normalizeShortAlphaId(req.body?.playerId);
    let depositAmountSol = DEFAULT_DEPOSIT_SOL;

    if (!playerId) {
      res.status(400).json({error: "playerId is required"});
      return;
    }
    try {
      depositAmountSol = parseDepositSol(req.body?.depositAmountSol);
    } catch (error) {
      res.status(400).json({error: (error as Error).message});
      return;
    }
    const depositAmountLamports = Math.floor(depositAmountSol * LAMPORTS_PER_SOL);

    const existingSnap = await db
      .collection(HOUSE_COLLECTION)
      .where("player1Id", "==", playerId)
      .limit(100)
      .get();

    const activeRooms = existingSnap.docs.filter((d) => {
      const h = d.data() as HouseDoc;
      return h.status === "waiting_for_player_2" || h.status === "awaiting_prerequisites";
    });

    const house: HouseDoc = {
      status: "waiting_for_player_2",
      player1Id: playerId,
      player1DepositReference: Keypair.generate().publicKey.toBase58(),
      player1RiddleStatus: "pending",
      player2RiddleStatus: "pending",
      depositAmountSol,
      depositAmountLamports,
      player1DepositConfirmed: false,
      player2DepositConfirmed: false,
      createdAt: FieldValue.serverTimestamp(),
      lastUpdatedAt: FieldValue.serverTimestamp(),
    };

    if (activeRooms.length > 0) {
      const batch = db.batch();
      activeRooms.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
    const houseRef = await createHouseWithShortId(house);

    res.json({
      houseId: houseRef.id,
      status: house.status,
      requiredDepositSol: depositAmountSol,
      requiredDepositLamports: depositAmountLamports,
    });
  }
);

export const leaveHouse = onRequest(
  {region: "asia-southeast1"},
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const houseId = normalizeShortAlphaId(req.body?.houseId);
    const playerId = normalizeShortAlphaId(req.body?.playerId);
    if (!houseId || !playerId) {
      res.status(400).json({error: "houseId and playerId are required"});
      return;
    }

    const houseRef = getHouseRef(houseId);
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(houseRef);
        if (!snap.exists) throw new Error("House not found");
        const house = snap.data() as HouseDoc;

        if (house.status === "in_progress" || house.status === "completed") {
          return;
        }

        if (house.player1Id === playerId) {
          tx.update(houseRef, {
            status: "cancelled",
            lastUpdatedAt: FieldValue.serverTimestamp(),
          });
          return;
        }

        if (house.player2Id === playerId) {
          tx.update(houseRef, {
            player2Id: FieldValue.delete(),
            player2SolanaAddress: FieldValue.delete(),
            player2Riddle: FieldValue.delete(),
            player2RiddleStatus: "pending",
            player2DepositConfirmed: false,
            player2DepositReference: FieldValue.delete(),
            status: "waiting_for_player_2",
            lastUpdatedAt: FieldValue.serverTimestamp(),
          });
        }
      });
      res.json({ok: true});
    } catch (error) {
      res.status(400).json({error: (error as Error).message});
    }
  }
);

export const cleanupPlayerRooms = onRequest(
  {region: "asia-southeast1"},
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const playerId = normalizeShortAlphaId(req.body?.playerId);
    if (!playerId) {
      res.status(400).json({error: "playerId is required"});
      return;
    }

    const creatorSnap = await db.collection(HOUSE_COLLECTION).where("player1Id", "==", playerId).limit(100).get();
    const joinerSnap = await db.collection(HOUSE_COLLECTION).where("player2Id", "==", playerId).limit(100).get();

    const batch = db.batch();
    let creatorCount = 0;
    let joinerCount = 0;

    creatorSnap.docs.forEach((doc) => {
      const house = doc.data() as HouseDoc;
      if (house.status === "completed") return;
      creatorCount += 1;
      batch.update(doc.ref, {
        status: "cancelled",
        lastUpdatedAt: FieldValue.serverTimestamp(),
      });
    });

    joinerSnap.docs.forEach((doc) => {
      const house = doc.data() as HouseDoc;
      if (house.status === "completed") return;
      joinerCount += 1;
      batch.update(doc.ref, {
        player2Id: FieldValue.delete(),
        player2SolanaAddress: FieldValue.delete(),
        player2Riddle: FieldValue.delete(),
        player2RiddleStatus: "pending",
        player2DepositConfirmed: false,
        player2DepositReference: FieldValue.delete(),
        status: "waiting_for_player_2",
        currentTurnPlayerId: FieldValue.delete(),
        winnerId: FieldValue.delete(),
        lastUpdatedAt: FieldValue.serverTimestamp(),
      });
    });

    if (creatorCount > 0 || joinerCount > 0) {
      await batch.commit();
    }

    res.json({
      ok: true,
      creatorRoomsCleared: creatorCount,
      joinedRoomsCleared: joinerCount,
    });
  }
);

export const joinHouse = onRequest(
  {region: "asia-southeast1"},
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const houseId = normalizeShortAlphaId(req.body?.houseId);
    const playerId = normalizeShortAlphaId(req.body?.playerId);

    if (!houseId || !playerId) {
      res.status(400).json({error: "houseId and playerId are required"});
      return;
    }

    const houseRef = getHouseRef(houseId);
    let requiredDepositSol = DEFAULT_DEPOSIT_SOL;
    let requiredDepositLamports = Math.floor(DEFAULT_DEPOSIT_SOL * LAMPORTS_PER_SOL);

    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(houseRef);
        if (!snap.exists) {
          throw new Error("House not found");
        }

        const house = snap.data() as HouseDoc;
        requiredDepositSol = house.depositAmountSol ?? DEFAULT_DEPOSIT_SOL;
        requiredDepositLamports = getDepositLamports(house);
        if (house.status !== "waiting_for_player_2") {
          throw new Error("House is not open for joining");
        }

        if (house.player1Id === playerId) {
          throw new Error("Cannot join your own house as player2");
        }

        tx.update(houseRef, {
          player2Id: playerId,
          player2DepositReference: Keypair.generate().publicKey.toBase58(),
          status: "awaiting_prerequisites",
          lastUpdatedAt: FieldValue.serverTimestamp(),
        });
      });

      res.json({
        houseId,
        status: "awaiting_prerequisites",
        requiredDepositSol,
        requiredDepositLamports,
      });
    } catch (error) {
      res.status(400).json({error: (error as Error).message});
    }
  }
);

export const joinRandomHouse = onRequest(
  {region: "asia-southeast1"},
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const playerId = normalizeShortAlphaId(req.body?.playerId);

    if (!playerId) {
      res.status(400).json({error: "playerId is required"});
      return;
    }

    const waitingSnap = await db
      .collection(HOUSE_COLLECTION)
      .where("status", "==", "waiting_for_player_2")
      .limit(30)
      .get();

    if (waitingSnap.empty) {
      res.status(404).json({error: "No available house", errorCode: "NO_AVAILABLE_HOUSE"});
      return;
    }

    for (const doc of waitingSnap.docs) {
      if (!/^[A-Z]{5}$/.test(doc.id)) {
        continue;
      }
      let requiredDepositSol = DEFAULT_DEPOSIT_SOL;
      let requiredDepositLamports = Math.floor(DEFAULT_DEPOSIT_SOL * LAMPORTS_PER_SOL);
      try {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(doc.ref);
          if (!snap.exists) throw new Error("House not found");

          const house = snap.data() as HouseDoc;
          requiredDepositSol = house.depositAmountSol ?? DEFAULT_DEPOSIT_SOL;
          requiredDepositLamports = getDepositLamports(house);
          if (house.status !== "waiting_for_player_2") {
            throw new Error("House already taken");
          }
          if (house.player1Id === playerId) {
            throw new Error("Cannot auto-join your own house");
          }

          tx.update(doc.ref, {
            player2Id: playerId,
            player2DepositReference: Keypair.generate().publicKey.toBase58(),
            status: "awaiting_prerequisites",
            lastUpdatedAt: FieldValue.serverTimestamp(),
          });
        });

        res.json({
          houseId: doc.id,
          status: "awaiting_prerequisites",
          requiredDepositSol,
          requiredDepositLamports,
        });
        return;
      } catch (error) {
        logger.warn("joinRandomHouse candidate failed", {houseId: doc.id, error});
      }
    }

    res.status(409).json({error: "No available house after retry", errorCode: "NO_AVAILABLE_HOUSE"});
  }
);

export const setRiddle = onRequest(
  {
    region: "asia-southeast1",
    secrets: [deepSeekApiKey],
  },
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const houseId = normalizeShortAlphaId(req.body?.houseId);
    const playerId = normalizeShortAlphaId(req.body?.playerId);
    const riddleText = toNonEmptyString(req.body?.riddleText);

    if (!houseId || !playerId || !riddleText) {
      res.status(400).json({error: "houseId, playerId, riddleText are required"});
      return;
    }
    if (!isSingleWord(riddleText)) {
      res.status(400).json({
        ok: false,
        riddleStatus: "rejected",
        error: "Riddle must be a single word",
        errorCode: "RIDDLE_SINGLE_WORD_REQUIRED",
      });
      return;
    }

    const apiKey = deepSeekApiKey.value();
    if (!apiKey) {
      res.status(500).json({error: "DEEPSEEK_API_KEY is missing"});
      return;
    }

    let deepSeekReply = "";
    try {
      deepSeekReply = await askDeepSeek(
        apiKey,
        "You validate a single-word riddle answer in Chinese or English. Reply with one word only: meaningful or not_meaningful.",
        `Check if this one word is meaningful: ${riddleText}`
      );
    } catch (error) {
      logger.error("DeepSeek riddle validation failed", error);
      res.status(502).json({error: "Riddle validation failed"});
      return;
    }

    const isMeaningful = isDeepSeekMeaningful(deepSeekReply);
    const houseRef = getHouseRef(houseId);

    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(houseRef);
        if (!snap.exists) throw new Error("House not found");

        const house = snap.data() as HouseDoc;
        const role = assertPlayerInHouse(house, playerId);
        if (!role) throw new Error("Player is not part of this house");

        const update: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> = {
          lastUpdatedAt: FieldValue.serverTimestamp(),
        };

        if (role === "player1") {
          update.player1Riddle = riddleText;
          update.player1RiddleStatus = isMeaningful ? "validated" : "rejected";
        } else {
          update.player2Riddle = riddleText;
          update.player2RiddleStatus = isMeaningful ? "validated" : "rejected";
        }

        tx.update(houseRef, update);
      });

      await tryStartGameIfReady(houseId);

      if (!isMeaningful) {
        res.status(400).json({
          ok: false,
          riddleStatus: "rejected",
          error: "Please choose a meaningful riddle word",
          errorCode: "RIDDLE_NOT_MEANINGFUL",
          reason: "DeepSeek marked riddle as not meaningful",
        });
        return;
      }

      res.json({ok: true, riddleStatus: "validated"});
    } catch (error) {
      res.status(400).json({error: (error as Error).message});
    }
  }
);

export const validateRiddle = onRequest(
  {
    region: "asia-southeast1",
    secrets: [deepSeekApiKey],
  },
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const riddleText = toNonEmptyString(req.body?.riddleText);
    if (!riddleText) {
      res.status(400).json({error: "riddleText is required"});
      return;
    }
    if (!isSingleWord(riddleText)) {
      res.status(400).json({
        ok: false,
        riddleStatus: "rejected",
        error: "Riddle must be a single word",
        errorCode: "RIDDLE_SINGLE_WORD_REQUIRED",
      });
      return;
    }

    const apiKey = deepSeekApiKey.value();
    if (!apiKey) {
      res.status(500).json({error: "DEEPSEEK_API_KEY is missing"});
      return;
    }

    let deepSeekReply = "";
    try {
      deepSeekReply = await askDeepSeek(
        apiKey,
        "You validate a single-word riddle answer in Chinese or English. Reply with one word only: meaningful or not_meaningful.",
        `Check if this one word is meaningful: ${riddleText}`
      );
    } catch (error) {
      logger.error("DeepSeek riddle validation failed", error);
      res.status(502).json({error: "Riddle validation failed"});
      return;
    }

    const isMeaningful = isDeepSeekMeaningful(deepSeekReply);
    if (!isMeaningful) {
      res.status(400).json({
        ok: false,
        riddleStatus: "rejected",
        error: "Please choose a meaningful riddle word",
        errorCode: "RIDDLE_NOT_MEANINGFUL",
      });
      return;
    }

    res.json({
      ok: true,
      riddleStatus: "validated",
    });
  }
);

export const confirmDeposit = onRequest(
  {
    region: "asia-southeast1",
    secrets: [gameEscrowWalletAddress, solanaRpcUrl],
  },
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const houseId = normalizeShortAlphaId(req.body?.houseId);
    const playerId = normalizeShortAlphaId(req.body?.playerId);
    const solanaTxId = toNonEmptyString(req.body?.solanaTxId);

    if (!houseId || !playerId || !solanaTxId) {
      res.status(400).json({error: "houseId, playerId, solanaTxId are required"});
      return;
    }

    const escrowAddress = toNonEmptyString(gameEscrowWalletAddress.value());
    const rpcUrl = toNonEmptyString(solanaRpcUrl.value());

    if (!escrowAddress || !rpcUrl) {
      res.status(500).json({error: "GAME_ESCROW_WALLET_ADDRESS or SOLANA_RPC_URL missing"});
      return;
    }

    const houseRef = getHouseRef(houseId);

    try {
      const snap = await houseRef.get();
      if (!snap.exists) {
        res.status(404).json({error: "House not found"});
        return;
      }

      const house = snap.data() as HouseDoc;
      const role = assertPlayerInHouse(house, playerId);
      if (!role) {
        res.status(403).json({error: "Player is not part of this house"});
        return;
      }
      const expectedDepositLamports = getDepositLamports(house);

      let tx: ParsedTransactionWithMeta;
      try {
        tx = await getParsedTransactionOrThrow(solanaTxId, rpcUrl);
      } catch (error) {
        res.status(400).json({error: (error as Error).message});
        return;
      }

      const senderAddress = findDepositSenderAddress(tx, escrowAddress, expectedDepositLamports);
      if (!senderAddress) {
        res.status(400).json({
          error: "Deposit not verified",
          expected: {
            to: escrowAddress,
            minLamports: expectedDepositLamports,
          },
        });
        return;
      }

      const update: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> = {
        lastUpdatedAt: FieldValue.serverTimestamp(),
      };

      if (role === "player1") {
        update.player1DepositConfirmed = true;
        update.player1SolanaAddress = senderAddress;
      } else {
        update.player2DepositConfirmed = true;
        update.player2SolanaAddress = senderAddress;
      }

      await houseRef.update(update);
      await tryStartGameIfReady(houseId);

      res.json({ok: true, depositConfirmed: true});
    } catch (error) {
      logger.error("confirmDeposit failed", error);
      res.status(500).json({error: "Internal error while confirming deposit"});
    }
  }
);

export const confirmDepositAuto = onRequest(
  {
    region: "asia-southeast1",
    secrets: [gameEscrowWalletAddress, solanaRpcUrl],
  },
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const houseId = normalizeShortAlphaId(req.body?.houseId);
    const playerId = normalizeShortAlphaId(req.body?.playerId);
    if (!houseId || !playerId) {
      res.status(400).json({error: "houseId and playerId are required"});
      return;
    }

    const escrowAddress = toNonEmptyString(gameEscrowWalletAddress.value());
    const rpcUrl = toNonEmptyString(solanaRpcUrl.value());
    if (!escrowAddress || !rpcUrl) {
      res.status(500).json({error: "GAME_ESCROW_WALLET_ADDRESS or SOLANA_RPC_URL missing"});
      return;
    }

    try {
      const houseRef = getHouseRef(houseId);
      const snap = await houseRef.get();
      if (!snap.exists) {
        res.status(404).json({error: "House not found"});
        return;
      }

      const house = snap.data() as HouseDoc;
      const role = assertPlayerInHouse(house, playerId);
      if (!role) {
        res.status(403).json({error: "Player is not part of this house"});
        return;
      }
      const alreadyConfirmed = role === "player1" ? house.player1DepositConfirmed : house.player2DepositConfirmed;
      if (alreadyConfirmed) {
        await tryStartGameIfReady(houseId);
        res.json({
          ok: true,
          depositConfirmed: true,
          alreadyConfirmed: true,
        });
        return;
      }
      const reference = role === "player1" ? house.player1DepositReference : house.player2DepositReference;
      if (!reference) {
        res.status(400).json({error: "Deposit reference missing. Call prepareDepositPayment first."});
        return;
      }

      const expectedDepositLamports = getDepositLamports(house);
      const connection = new Connection(rpcUrl, "confirmed");
      let referencePubkey: PublicKey;
      try {
        referencePubkey = new PublicKey(reference);
      } catch {
        res.status(400).json({error: "Invalid deposit reference format"});
        return;
      }

      let signatures: Array<{signature: string}> = [];
      try {
        signatures = await connection.getSignaturesForAddress(referencePubkey, {limit: 20}) as Array<{signature: string}>;
      } catch (sigError) {
        const msg = String((sigError as Error)?.message ?? sigError);
        logger.warn("confirmDepositAuto reference query failed, fallback to escrow scan", {
          houseId,
          playerId,
          error: msg,
        });
        const escrowPubkey = new PublicKey(escrowAddress);
        signatures = await connection.getSignaturesForAddress(escrowPubkey, {limit: 60}) as Array<{signature: string}>;
      }
      for (const item of signatures) {
        if (!item.signature) continue;
        let tx: ParsedTransactionWithMeta | null = null;
        try {
          tx = await connection.getParsedTransaction(item.signature, {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 0,
          });
        } catch (txError) {
          const msg = String((txError as Error)?.message ?? txError);
          if (msg.includes("429")) {
            res.status(503).json({
              ok: false,
              depositConfirmed: false,
              error: "RPC rate limited",
              errorCode: "RPC_RATE_LIMITED",
            });
            return;
          }
          logger.warn("confirmDepositAuto skip tx due to parse error", {
            houseId,
            playerId,
            signature: item.signature,
            error: msg,
          });
          continue;
        }
        if (!tx) continue;
        if (!txHasReference(tx, reference)) continue;
        const senderAddress = findDepositSenderAddress(tx, escrowAddress, expectedDepositLamports);
        if (!senderAddress) continue;

        const update: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> = {
          lastUpdatedAt: FieldValue.serverTimestamp(),
        };
        if (role === "player1") {
          update.player1DepositConfirmed = true;
          update.player1SolanaAddress = senderAddress;
        } else {
          update.player2DepositConfirmed = true;
          update.player2SolanaAddress = senderAddress;
        }
        await houseRef.update(update);
        await tryStartGameIfReady(houseId);
        res.json({
          ok: true,
          depositConfirmed: true,
          solanaTxId: item.signature,
        });
        return;
      }

      res.status(404).json({
        ok: false,
        depositConfirmed: false,
        error: "No matching deposit transaction found yet",
        errorCode: "DEPOSIT_NOT_FOUND_YET",
      });
    } catch (error) {
      const msg = String((error as Error)?.message ?? error);
      if (msg.includes("429")) {
        res.status(503).json({
          ok: false,
          depositConfirmed: false,
          error: "RPC rate limited",
          errorCode: "RPC_RATE_LIMITED",
        });
        return;
      }
      logger.error("confirmDepositAuto failed", {
        houseId,
        playerId,
        message: msg,
        stack: (error as Error)?.stack ?? "",
      });
      res.status(500).json({
        ok: false,
        depositConfirmed: false,
        error: "Internal server error",
        errorCode: "AUTO_CONFIRM_FAILED",
      });
    }
  }
);

export const processGuess = onRequest(
  {
    region: "asia-southeast1",
    secrets: [deepSeekApiKey],
  },
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const houseId = normalizeShortAlphaId(req.body?.houseId);
    const guesserPlayerId = normalizeShortAlphaId(req.body?.guesserPlayerId);
    const riddleOwnerId = normalizeShortAlphaId(req.body?.riddleOwnerId);
    const guessText = toNonEmptyString(req.body?.guessText);

    if (!houseId || !guesserPlayerId || !riddleOwnerId || !guessText) {
      res.status(400).json({error: "houseId, guesserPlayerId, riddleOwnerId, guessText are required"});
      return;
    }

    const apiKey = deepSeekApiKey.value();
    if (!apiKey) {
      res.status(500).json({error: "DEEPSEEK_API_KEY is missing"});
      return;
    }

    const houseRef = getHouseRef(houseId);
    const snap = await houseRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "House not found"});
      return;
    }

    const house = snap.data() as HouseDoc;
    if (house.status !== "in_progress") {
      res.status(400).json({error: "Game is not in progress"});
      return;
    }

    if (house.currentTurnPlayerId !== guesserPlayerId) {
      res.status(409).json({error: "Not your turn"});
      return;
    }

    if (guesserPlayerId === riddleOwnerId) {
      res.status(400).json({error: "Cannot guess your own riddle"});
      return;
    }

    const riddle = house.player1Id === riddleOwnerId ? house.player1Riddle : house.player2Riddle;
    if (!riddle) {
      res.status(400).json({error: "Riddle not found for riddleOwnerId"});
      return;
    }

    let deepSeekReply = "";
    const isQuestion = looksLikeYesNoQuestion(guessText);
    try {
      if (isQuestion) {
        deepSeekReply = await askDeepSeek(
          apiKey,
          "You evaluate yes/no questions about a hidden riddle answer. Reply with one word only: yes or no.",
          `Hidden answer: ${riddle}\nQuestion: ${guessText}`
        );
      } else {
        deepSeekReply = await askDeepSeek(
          apiKey,
          "You evaluate guesses for riddles. Reply with one word only: correct or wrong.",
          `Riddle: ${riddle}\nGuess: ${guessText}`
        );
      }
    } catch (error) {
      logger.error("DeepSeek guess validation failed", error);
      res.status(502).json({error: "Guess validation failed"});
      return;
    }

    const result = isQuestion
      ? (isDeepSeekYes(deepSeekReply) ? "yes" : "no")
      : (isDeepSeekCorrect(deepSeekReply) ? "correct" : "wrong");
    const guessRef = houseRef.collection(GUESS_SUBCOLLECTION).doc();

    try {
      await db.runTransaction(async (tx) => {
        const latest = await tx.get(houseRef);
        if (!latest.exists) throw new Error("House not found");

        const current = latest.data() as HouseDoc;
        if (current.status !== "in_progress") {
          throw new Error("Game is no longer in progress");
        }
        if (current.currentTurnPlayerId !== guesserPlayerId) {
          throw new Error("Turn has changed");
        }

        tx.set(guessRef, {
          playerId: guesserPlayerId,
          riddleOwnerId,
          guessText,
          deepSeekResponse: result,
          timestamp: FieldValue.serverTimestamp(),
        });

        if (result === "correct") {
          tx.update(houseRef, {
            status: "completed",
            winnerId: guesserPlayerId,
            awardStatus: "pending",
            currentTurnPlayerId: null,
            lastUpdatedAt: FieldValue.serverTimestamp(),
          });
          return;
        }

        const nextPlayerId = getOtherPlayerId(current, guesserPlayerId);
        tx.update(houseRef, {
          currentTurnPlayerId: nextPlayerId,
          lastUpdatedAt: FieldValue.serverTimestamp(),
        });
      });

      if (isQuestion) {
        res.json({
          ok: true,
          mode: "question",
          answer: result,
        });
        return;
      }
      res.json({
        ok: true,
        mode: "guess",
        result,
      });
    } catch (error) {
      res.status(409).json({error: (error as Error).message});
    }
  }
);

export const checkGameReady = onDocumentUpdated(
  {
    document: `${HOUSE_COLLECTION}/{houseId}`,
    region: "asia-southeast1",
  },
  async (event) => {
    const houseId = event.params.houseId;
    const after = event.data?.after.data() as HouseDoc | undefined;
    if (!after) return;

    const wasReady =
      (event.data?.before.data() as HouseDoc | undefined)?.status === "in_progress";

    const isReadyNow =
      after.player1RiddleStatus === "validated" &&
      after.player2RiddleStatus === "validated" &&
      after.player1DepositConfirmed &&
      after.player2DepositConfirmed;

    if (!isReadyNow || wasReady) return;

    try {
      await tryStartGameIfReady(houseId);
    } catch (error) {
      logger.error("checkGameReady failed", {houseId, error});
    }
  }
);

export const handleAwardPayout = onDocumentUpdated(
  {
    document: `${HOUSE_COLLECTION}/{houseId}`,
    region: "asia-southeast1",
    secrets: [backendWalletPrivateKey, solanaRpcUrl],
  },
  async (event) => {
    const houseId = event.params.houseId;
    const houseRef = getHouseRef(houseId);

    let winnerAddress = "";
    let winnerId = "";
    let awardLamports = 0;

    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(houseRef);
        if (!snap.exists) {
          throw new Error("House not found");
        }

        const house = snap.data() as HouseDoc;
        if (house.status !== "completed") {
          return;
        }
        if (house.awardTransactionId || house.awardStatus === "paid") {
          return;
        }
        if (house.awardStatus === "processing") {
          return;
        }

        winnerAddress = getWinnerAddress(house);
        winnerId = house.winnerId ?? "";
        awardLamports = getAwardLamports(house);

        tx.update(houseRef, {
          awardStatus: "processing",
          awardError: FieldValue.delete(),
          lastUpdatedAt: FieldValue.serverTimestamp(),
        });
      });

      if (!winnerAddress || !winnerId) {
        return;
      }
      if (!Number.isFinite(awardLamports) || awardLamports <= 0) {
        throw new Error("Invalid award lamports calculated");
      }

      const rpc = toNonEmptyString(solanaRpcUrl.value());
      const backendKey = toNonEmptyString(backendWalletPrivateKey.value());
      if (!rpc || !backendKey) {
        throw new Error("SOLANA_RPC_URL or BACKEND_WALLET_PRIVATE_KEY missing");
      }

      const signer = parseBackendSigner(backendKey);
      const connection = new Connection(rpc, "confirmed");
      const toPubkey = new PublicKey(winnerAddress);

      const tx = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: signer.publicKey,
          toPubkey,
          lamports: awardLamports,
        })
      );

      const signature = await sendAndConfirmTransaction(connection, tx, [signer], {
        commitment: "confirmed",
      });

      await houseRef.update({
        awardStatus: "paid",
        awardTransactionId: signature,
        lastUpdatedAt: FieldValue.serverTimestamp(),
      });
    } catch (error) {
      logger.error("handleAwardPayout failed", {houseId, error});
      await houseRef.update({
        awardStatus: "failed",
        awardError: String((error as Error).message ?? error),
        lastUpdatedAt: FieldValue.serverTimestamp(),
      });
    }
  }
);

export const getGameSessionToken = onRequest(
  {
    region: "asia-southeast1",
    secrets: [deepSeekApiKey],
  },
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const userId = toNonEmptyString(req.body?.userId) || "anonymous";
    const issuedAt = Date.now();

    res.json({
      token: `${userId}-${issuedAt}`,
      expiresInSeconds: 300,
      note: "Development session token endpoint. Replace with Firebase Auth/App Check in production.",
    });
  }
);

export const signWalletPayload = onRequest(
  {
    region: "asia-southeast1",
    secrets: [gameEscrowWalletAddress],
  },
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const payload = toNonEmptyString(req.body?.payload);
    if (!payload) {
      res.status(400).json({error: "payload is required"});
      return;
    }

    const escrow = gameEscrowWalletAddress.value();
    res.json({
      payload,
      signer: escrow,
      note: "Placeholder signing endpoint. Use backend custodial signing in production.",
    });
  }
);

export const prepareDepositPayment = onRequest(
  {
    region: "asia-southeast1",
    secrets: [gameEscrowWalletAddress, solanaRpcUrl],
  },
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const houseId = normalizeShortAlphaId(req.body?.houseId);
    const playerId = normalizeShortAlphaId(req.body?.playerId);
    const expectedDepositSolRaw = req.body?.expectedDepositSol;
    if (!houseId || !playerId) {
      res.status(400).json({error: "houseId and playerId are required"});
      return;
    }

    const escrow = toNonEmptyString(gameEscrowWalletAddress.value());
    if (!escrow) {
      res.status(500).json({error: "GAME_ESCROW_WALLET_ADDRESS missing"});
      return;
    }
    const rpcUrl = toNonEmptyString(solanaRpcUrl.value());
    if (!rpcUrl) {
      res.status(500).json({error: "SOLANA_RPC_URL missing"});
      return;
    }
    let escrowPubkey: PublicKey;
    try {
      // Validate recipient address before creating Solana Pay URL to avoid wallet simulation failure.
      escrowPubkey = new PublicKey(escrow);
    } catch {
      res.status(500).json({
        error: "Escrow wallet address is invalid",
        errorCode: "ESCROW_ADDRESS_INVALID",
      });
      return;
    }
    try {
      const connection = new Connection(rpcUrl, "confirmed");
      const escrowInfo = await connection.getAccountInfo(escrowPubkey, "confirmed");
      if (!escrowInfo) {
        res.status(500).json({
          error: "Escrow address does not exist on-chain",
          errorCode: "ESCROW_ACCOUNT_NOT_FOUND",
        });
        return;
      }
    } catch (e) {
      logger.warn("prepareDepositPayment escrow chain check failed", {
        houseId,
        playerId,
        error: String((e as Error)?.message ?? e),
      });
    }

    const snap = await getHouseRef(houseId).get();
    if (!snap.exists) {
      res.status(404).json({error: "House not found"});
      return;
    }
    const house = snap.data() as HouseDoc;
    const role = assertPlayerInHouse(house, playerId);
    if (!role) {
      res.status(403).json({error: "Player is not part of this house"});
      return;
    }

    const normalizedLamports = getDepositLamports(house);
    if (expectedDepositSolRaw !== undefined && expectedDepositSolRaw !== null && expectedDepositSolRaw !== "") {
      const expectedDepositSol = Number(expectedDepositSolRaw);
      if (Number.isFinite(expectedDepositSol) && expectedDepositSol > 0) {
        const expectedLamports = Math.floor(expectedDepositSol * LAMPORTS_PER_SOL);
        if (Math.abs(expectedLamports - normalizedLamports) > 0) {
          res.status(409).json({
            error: "Deposit mismatch",
            errorCode: "DEPOSIT_MISMATCH",
            expectedDepositSol,
            actualDepositSol: normalizedLamports / LAMPORTS_PER_SOL,
          });
          return;
        }
      }
    }
    if (house.depositAmountLamports !== normalizedLamports) {
      await getHouseRef(houseId).update({
        depositAmountLamports: normalizedLamports,
        lastUpdatedAt: FieldValue.serverTimestamp(),
      });
    }

    let reference = role === "player1" ? house.player1DepositReference : house.player2DepositReference;
    if (!reference) {
      reference = Keypair.generate().publicKey.toBase58();
      const referenceUpdate: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> = {
        lastUpdatedAt: FieldValue.serverTimestamp(),
      };
      if (role === "player1") {
        referenceUpdate.player1DepositReference = reference;
      } else {
        referenceUpdate.player2DepositReference = reference;
      }
      await getHouseRef(houseId).update(referenceUpdate);
    }

    const depositLamports = normalizedLamports;
    const depositSol = (depositLamports / LAMPORTS_PER_SOL).toFixed(9).replace(/0+$/, "").replace(/\.$/, "");
    const solanaPayUrl = `solana:${escrow}?amount=${depositSol}&reference=${reference}&cluster=mainnet-beta`;

    res.json({
      houseId,
      playerId,
      escrowWalletAddress: escrow,
      requiredDepositLamports: depositLamports,
      requiredDepositSol: Number(depositSol),
      solanaPayUrl,
      reference,
    });
  }
);

export const health = onRequest(
  {region: "asia-southeast1"},
  async (_req, res) => {
    writeCors(res);
    res.json({ok: true});
  }
);

export const getHouseState = onRequest(
  {region: "asia-southeast1"},
  async (req, res) => {
    writeCors(res);
    if (handleCorsAndMethod(req.method, res)) return;

    const houseId = normalizeShortAlphaId(req.body?.houseId);
    if (!houseId) {
      res.status(400).json({error: "houseId is required"});
      return;
    }

    const snap = await getHouseRef(houseId).get();
    if (!snap.exists) {
      res.status(404).json({error: "House not found"});
      return;
    }

    const house = snap.data();
    const guessesSnap = await getHouseRef(houseId)
      .collection(GUESS_SUBCOLLECTION)
      .orderBy("timestamp", "desc")
      .limit(20)
      .get();

    const guesses = guessesSnap.docs.map((d) => ({id: d.id, ...d.data()}));

    res.json({
      houseId,
      house,
      guesses,
    });
  }
);
