package com.game.riddle

import android.animation.AnimatorSet
import android.animation.ObjectAnimator
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.animation.AccelerateDecelerateInterpolator
import android.widget.Toast
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.content.ContextCompat
import androidx.core.os.LocaleListCompat
import androidx.core.widget.doAfterTextChanged
import androidx.fragment.app.Fragment
import com.game.riddle.databinding.FragmentFirstBinding
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import kotlin.random.Random

class FirstFragment : Fragment() {

    private enum class FlowMode {
        HOME,
        CREATE_RIDDLE,
        CREATE_DEPOSIT,
        JOIN_DEPOSIT,
        WAITING,
        JOIN_PICK,
        JOIN_RIDDLE,
        IN_GAME
    }

    private var _binding: FragmentFirstBinding? = null
    private val binding get() = _binding!!

    private val httpClient = OkHttpClient()
    private val baseUrl = "https://asia-southeast1-riddledeul.cloudfunctions.net"

    private val prefName = "riddle_duel_prefs"
    private val shortIdAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    private val shortIdRegex = Regex("^[A-Za-z]{5}$")
    private val keyPlayerId = "player_id"
    private val keyPreferredLang = "preferred_lang"
    private val keyFlowMode = "flow_mode"
    private val keyCurrentHouseId = "current_house_id"
    private val keyPendingRiddle = "pending_riddle"
    private val keyRequiredDeposit = "required_deposit"
    private val keyIsCreator = "is_creator"

    private lateinit var playerId: String
    private var flowMode: FlowMode = FlowMode.HOME

    private var currentHouseId: String? = null
    private var pendingRiddle: String? = null
    private var requiredDepositSol: Double? = null
    private var isCreator: Boolean = false
    private var housePlayer1Id: String? = null
    private var housePlayer2Id: String? = null
    private var houseCurrentTurnPlayerId: String? = null
    private var createSubmitting = false
    private var resultBannerKey: String? = null
    private var autoExitScheduledHouseId: String? = null

    private val handler = Handler(Looper.getMainLooper())
    private var confirmRetryCount = 0
    private val autoExitRunnable = Runnable {
        clearLocalRoomState()
        setStatus(getString(R.string.status_room_exited))
        applyUiState()
    }

    private val depositConfirmRunnable = object : Runnable {
        override fun run() {
            val houseId = currentHouseId ?: return
            postJson(
                functionName = "confirmDepositAuto",
                body = JSONObject().put("houseId", houseId).put("playerId", playerId),
                onSuccess = {
                    setStatus(getString(R.string.status_game_starting_soon))
                    refreshHouseState(afterRefresh = { pollUntilGameStarts() })
                },
                onError = {
                    confirmRetryCount += 1
                    if (confirmRetryCount < 20) {
                        setStatus(getString(R.string.status_wait_chain_confirming, confirmRetryCount))
                        handler.postDelayed(this, 6000)
                    } else {
                        setStatus(getString(R.string.status_confirm_timeout))
                    }
                }
            )
        }
    }

    override fun onCreateView(
        inflater: LayoutInflater,
        container: ViewGroup?,
        savedInstanceState: Bundle?
    ): View {
        _binding = FragmentFirstBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        playerId = loadOrCreatePlayerId()
        ensureDefaultLanguage()
        restoreUiSession()
        forceResetSessionOnLaunch()
        normalizeRestoredFlowState()
        binding.textPlayerId.text = getString(R.string.player_id_label, playerId)
        setStatus(getString(R.string.status_idle))

        binding.buttonCreateHouse.setOnClickListener {
            if (!currentHouseId.isNullOrBlank()) {
                toast(getString(R.string.error_active_room_in_progress))
                return@setOnClickListener
            }
            flowMode = FlowMode.CREATE_RIDDLE
            pendingRiddle = null
            currentHouseId = null
            requiredDepositSol = null
            isCreator = true
            applyUiState()
        }
        binding.buttonJoinHouse.setOnClickListener {
            if (!currentHouseId.isNullOrBlank()) {
                toast(getString(R.string.error_active_room_in_progress))
                return@setOnClickListener
            }
            flowMode = FlowMode.JOIN_PICK
            pendingRiddle = null
            currentHouseId = null
            requiredDepositSol = null
            isCreator = false
            applyUiState()
        }

        binding.buttonJoinById.setOnClickListener { joinById() }
        binding.buttonJoinRandom.setOnClickListener { joinRandom() }
        binding.buttonConfirmRiddle.setOnClickListener { onConfirmRiddle() }
        binding.buttonConfirmDepositAndPay.setOnClickListener { onConfirmDepositAndPay() }
        binding.buttonRefreshHouse.setOnClickListener { refreshHouseState() }
        binding.buttonExitHouse.setOnClickListener { exitRoom() }
        binding.buttonSubmitGuess.setOnClickListener { submitGuess() }
        binding.inputDepositAmount.doAfterTextChanged {
            if (flowMode == FlowMode.CREATE_DEPOSIT) {
                updatePayButtonLabel()
            }
        }

        binding.buttonLangEn.setOnClickListener { switchLanguage("en") }
        binding.buttonLangZh.setOnClickListener { switchLanguage("zh") }

        applyUiState()
        cleanupRoomsOnLaunch()
    }

    private fun applyUiState() {
        if (_binding == null) return

        normalizeRestoredFlowState()

        val isJoinPick = flowMode == FlowMode.JOIN_PICK
        val showHome = currentHouseId.isNullOrBlank() && flowMode != FlowMode.IN_GAME
        val showRiddle = flowMode == FlowMode.CREATE_RIDDLE || flowMode == FlowMode.JOIN_RIDDLE
        val showDeposit = flowMode == FlowMode.CREATE_DEPOSIT || flowMode == FlowMode.JOIN_DEPOSIT
        val showInGame = flowMode == FlowMode.IN_GAME
        val showRoomInfo = flowMode == FlowMode.WAITING || flowMode == FlowMode.IN_GAME || showRiddle || showDeposit
        val showRules = currentHouseId.isNullOrBlank()

        binding.sectionHome.visibility = if (showHome) View.VISIBLE else View.GONE
        binding.textRules.visibility = if (showRules) View.VISIBLE else View.GONE
        binding.sectionJoin.visibility = if (isJoinPick) View.VISIBLE else View.GONE
        binding.sectionRiddle.visibility = if (showRiddle) View.VISIBLE else View.GONE
        binding.sectionDeposit.visibility = if (showDeposit) View.VISIBLE else View.GONE
        binding.sectionInGame.visibility = if (showInGame) View.VISIBLE else View.GONE
        binding.textHouseId.visibility = if (showRoomInfo && !currentHouseId.isNullOrBlank()) View.VISIBLE else View.GONE
        binding.buttonRefreshHouse.visibility = if (showRoomInfo && !currentHouseId.isNullOrBlank()) View.VISIBLE else View.GONE
        binding.buttonExitHouse.visibility = if (showRoomInfo && !currentHouseId.isNullOrBlank()) View.VISIBLE else View.GONE
        if (!showInGame) {
            binding.sectionResult.visibility = View.GONE
            resultBannerKey = null
        }

        val depositText = requiredDepositSol?.toString() ?: "-"
        binding.textRequiredDeposit.text = getString(R.string.required_deposit_label, depositText)

        if (!currentHouseId.isNullOrBlank()) {
            binding.textHouseId.text = getString(R.string.house_id_label, currentHouseId)
        }

        val creatorDepositMode = flowMode == FlowMode.CREATE_DEPOSIT
        binding.inputLayoutDepositAmount.visibility = if (creatorDepositMode) View.VISIBLE else View.GONE
        updatePayButtonLabel()

        val myTurn = houseCurrentTurnPlayerId == playerId
        val canInputGuess = myTurn && !housePlayer1Id.isNullOrBlank() && !housePlayer2Id.isNullOrBlank()
        binding.buttonSubmitGuess.isEnabled = canInputGuess
        binding.inputGuess.isEnabled = canInputGuess
        binding.inputGuess.isFocusable = canInputGuess
        binding.inputGuess.isFocusableInTouchMode = canInputGuess
        binding.inputGuess.isCursorVisible = canInputGuess
        binding.inputGuess.alpha = if (canInputGuess) 1f else 0.65f
        binding.textTurnInfo.text = when {
            !showInGame -> ""
            myTurn -> getString(R.string.status_your_turn)
            else -> getString(R.string.status_other_turn)
        }
        persistUiSession()
    }

    private fun normalizeRestoredFlowState() {
        val hasHouse = !currentHouseId.isNullOrBlank()
        when (flowMode) {
            FlowMode.WAITING,
            FlowMode.JOIN_RIDDLE,
            FlowMode.JOIN_DEPOSIT,
            FlowMode.IN_GAME -> if (!hasHouse) flowMode = FlowMode.HOME
            else -> Unit
        }
    }

    private fun forceResetSessionOnLaunch() {
        handler.removeCallbacksAndMessages(null)
        flowMode = FlowMode.HOME
        currentHouseId = null
        pendingRiddle = null
        requiredDepositSol = null
        isCreator = false
        housePlayer1Id = null
        housePlayer2Id = null
        houseCurrentTurnPlayerId = null
        autoExitScheduledHouseId = null
    }

    private fun cleanupRoomsOnLaunch() {
        postJson(
            functionName = "cleanupPlayerRooms",
            body = JSONObject().put("playerId", playerId),
            onSuccess = {
                forceResetSessionOnLaunch()
                setStatus(getString(R.string.status_idle))
                applyUiState()
            },
            onError = {
                forceResetSessionOnLaunch()
                setStatus(getString(R.string.status_idle))
                applyUiState()
            }
        )
    }

    private fun joinById() {
        val houseId = canonicalizeShortId(binding.inputHouseId.text.toString().trim())
        if (houseId.isEmpty()) {
            toast(getString(R.string.msg_enter_house_id))
            return
        }
        binding.inputHouseId.setText(houseId)

        setStatus(getString(R.string.status_joining_house))
        postJson(
            functionName = "joinHouse",
            body = JSONObject().put("houseId", houseId).put("playerId", playerId),
            onSuccess = { json ->
                currentHouseId = json.optString("houseId")
                requiredDepositSol = json.optDouble("requiredDepositSol", 0.0)
                flowMode = FlowMode.JOIN_RIDDLE
                isCreator = false
                setStatus(getString(R.string.status_join_success_set_riddle))
                applyUiState()
            }
        )
    }

    private fun joinRandom() {
        setStatus(getString(R.string.status_random_matching))
        postJson(
            functionName = "joinRandomHouse",
            body = JSONObject().put("playerId", playerId),
            onSuccess = { json ->
                currentHouseId = json.optString("houseId")
                requiredDepositSol = json.optDouble("requiredDepositSol", 0.0)
                flowMode = FlowMode.JOIN_RIDDLE
                isCreator = false
                setStatus(getString(R.string.status_random_match_success_set_riddle))
                applyUiState()
            }
        )
    }

    private fun onConfirmRiddle() {
        val riddle = binding.inputRiddle.text.toString().trim()
        if (riddle.isEmpty()) {
            toast(getString(R.string.msg_enter_riddle))
            return
        }

        pendingRiddle = riddle
        when (flowMode) {
            FlowMode.CREATE_RIDDLE -> {
                setStatus(getString(R.string.status_validating_riddle))
                postJson(
                    functionName = "validateRiddle",
                    body = JSONObject().put("riddleText", riddle),
                    onSuccess = {
                        flowMode = FlowMode.CREATE_DEPOSIT
                        setStatus(getString(R.string.status_riddle_valid_set_deposit))
                        applyUiState()
                    }
                )
            }

            FlowMode.JOIN_RIDDLE -> submitRiddleForJoiner(riddle)
            else -> Unit
        }
    }

    private fun onConfirmDepositAndPay() {
        when (flowMode) {
            FlowMode.CREATE_DEPOSIT -> {
                if (createSubmitting) return
                val depositValue = binding.inputDepositAmount.text.toString().trim().toDoubleOrNull()
                if (depositValue == null || depositValue <= 0) {
                    toast(getString(R.string.msg_invalid_deposit))
                    return
                }

                val riddle = pendingRiddle
                if (riddle.isNullOrBlank()) {
                    toast(getString(R.string.msg_set_riddle_first))
                    return
                }

                setStatus(getString(R.string.status_creating_house))
                createSubmitting = true
                binding.buttonConfirmDepositAndPay.isEnabled = false
                postJson(
                    functionName = "createHouse",
                    body = JSONObject().put("playerId", playerId).put("depositAmountSol", depositValue),
                    onSuccess = { json ->
                        createSubmitting = false
                        binding.buttonConfirmDepositAndPay.isEnabled = true
                        currentHouseId = json.optString("houseId")
                        requiredDepositSol = json.optDouble("requiredDepositSol", depositValue)
                        isCreator = true
                        setStatus(getString(R.string.status_house_created_submitting_riddle))
                        applyUiState()
                        submitRiddleThenOpenWallet(riddle)
                    },
                    onError = {
                        createSubmitting = false
                        binding.buttonConfirmDepositAndPay.isEnabled = true
                    }
                )
            }
            FlowMode.JOIN_DEPOSIT -> {
                val houseId = currentHouseId
                if (houseId.isNullOrBlank()) {
                    toast(getString(R.string.msg_house_id_missing))
                    return
                }
                openWalletWithPresetDeposit(houseId)
            }
            else -> Unit
        }
    }

    private fun submitRiddleForJoiner(riddle: String) {
        val houseId = currentHouseId
        if (houseId.isNullOrBlank()) {
            toast(getString(R.string.msg_house_id_missing))
            return
        }
        setStatus(getString(R.string.status_submitting_riddle))
        postJson(
            functionName = "setRiddle",
            body = JSONObject().put("houseId", houseId).put("playerId", playerId).put("riddleText", riddle),
            onSuccess = {
                flowMode = FlowMode.JOIN_DEPOSIT
                setStatus(getString(R.string.status_riddle_valid_confirm_payment))
                applyUiState()
            }
        )
    }

    private fun submitRiddleThenOpenWallet(riddle: String) {
        val houseId = currentHouseId
        if (houseId.isNullOrBlank()) {
            toast(getString(R.string.msg_house_id_missing))
            return
        }
        postJson(
            functionName = "setRiddle",
            body = JSONObject().put("houseId", houseId).put("playerId", playerId).put("riddleText", riddle),
            onSuccess = { openWalletWithPresetDeposit(houseId) }
        )
    }

    private fun openWalletWithPresetDeposit(houseId: String) {
        setStatus(getString(R.string.status_preparing_payment))
        val expected = requiredDepositSol
        postJson(
            functionName = "prepareDepositPayment",
            body = JSONObject()
                .put("houseId", houseId)
                .put("playerId", playerId)
                .put("expectedDepositSol", expected),
            onSuccess = { json ->
                val actual = json.optDouble("requiredDepositSol", requiredDepositSol ?: 0.0)
                if (expected != null && expected > 0 && kotlin.math.abs(actual - expected) > 0.000000001) {
                    setStatus(getString(R.string.error_deposit_mismatch_retry))
                    toast(getString(R.string.error_deposit_mismatch_retry))
                    return@postJson
                }
                requiredDepositSol = actual
                applyUiState()
                val url = json.optString("solanaPayUrl")
                if (url.isBlank()) {
                    setStatus(getString(R.string.status_payment_link_failed))
                    return@postJson
                }
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    setStatus(getString(R.string.status_wallet_opened_complete_payment))
                    if (flowMode == FlowMode.CREATE_DEPOSIT || flowMode == FlowMode.JOIN_DEPOSIT) {
                        flowMode = FlowMode.WAITING
                    }
                    applyUiState()
                    startAutoConfirmDeposit()
                } catch (_: Exception) {
                    setStatus(getString(R.string.status_wallet_not_found))
                    toast(getString(R.string.msg_install_solana_wallet))
                }
            }
        )
    }

    private fun startAutoConfirmDeposit() {
        confirmRetryCount = 0
        handler.removeCallbacks(depositConfirmRunnable)
        handler.postDelayed(depositConfirmRunnable, 3000)
    }

    private fun pollUntilGameStarts() {
        val houseId = currentHouseId ?: return
        postJson(
            functionName = "getHouseState",
            body = JSONObject().put("houseId", houseId),
            onSuccess = { json ->
                val status = json.optJSONObject("house")?.optString("status") ?: ""
                renderHouseState(json)
                if (status == "in_progress") {
                    flowMode = FlowMode.IN_GAME
                    setStatus(getString(R.string.game_started))
                    applyUiState()
                    pollInGameState()
                } else if (status == "completed") {
                    flowMode = FlowMode.IN_GAME
                    applyUiState()
                } else {
                    flowMode = FlowMode.WAITING
                    setStatus(
                        when (status) {
                            "waiting_for_player_2" -> getString(R.string.status_waiting_player2_join)
                            "awaiting_prerequisites" -> getString(R.string.waiting_other_player)
                            else -> getString(R.string.waiting_other_player)
                        }
                    )
                    applyUiState()
                    handler.postDelayed({ pollUntilGameStarts() }, 6000)
                }
            },
            onError = { handler.postDelayed({ pollUntilGameStarts() }, 6000) }
        )
    }

    private fun refreshHouseState(afterRefresh: (() -> Unit)? = null) {
        val houseId = currentHouseId ?: canonicalizeShortId(binding.inputHouseId.text.toString().trim())
        if (houseId.isBlank()) {
            toast(getString(R.string.msg_house_id_empty))
            return
        }
        currentHouseId = houseId
        postJson(
            functionName = "getHouseState",
            body = JSONObject().put("houseId", houseId),
            onSuccess = { json ->
                renderHouseState(json)
                val status = json.optJSONObject("house")?.optString("status") ?: ""
                if (status == "in_progress") {
                    flowMode = FlowMode.IN_GAME
                    setStatus(getString(R.string.game_started))
                    pollInGameState()
                } else if (status == "completed") {
                    flowMode = FlowMode.IN_GAME
                }
                applyUiState()
                afterRefresh?.invoke()
            }
        )
    }

    private fun renderHouseState(json: JSONObject) {
        val house = json.optJSONObject("house") ?: JSONObject()
        housePlayer1Id = house.optString("player1Id").ifBlank { null }
        housePlayer2Id = house.optString("player2Id").ifBlank { null }
        houseCurrentTurnPlayerId = house.optString("currentTurnPlayerId").ifBlank { null }
        val status = house.optString("status")
        val winnerId = house.optString("winnerId").ifBlank { null }
        val deposit = house.optDouble("depositAmountSol", 0.0)
        if (deposit > 0) {
            requiredDepositSol = deposit
            binding.inputDepositAmount.setText(deposit.toString())
            binding.textRequiredDeposit.text = getString(R.string.required_deposit_label, deposit.toString())
        }
        val text = StringBuilder()
            .append(getString(R.string.state_house_id)).append(json.optString("houseId")).append("\n")
            .append(getString(R.string.state_status)).append(house.optString("status")).append("\n")
            .append(getString(R.string.state_deposit_amount_sol)).append(house.optDouble("depositAmountSol", 0.0)).append("\n")
            .append(getString(R.string.state_p1_deposit_confirmed)).append(house.optBoolean("player1DepositConfirmed")).append("\n")
            .append(getString(R.string.state_p2_deposit_confirmed)).append(house.optBoolean("player2DepositConfirmed")).append("\n")
            .append(getString(R.string.state_award_status)).append(house.optString("awardStatus")).append("\n")
        val history = buildGuessHistory(json)
        if (history.isNotBlank()) {
            text.append("\n").append(history)
            binding.textGuessFeedback.text = history
        }
        binding.textHouseState.text = text.toString()
        binding.textHouseId.text = getString(R.string.house_id_label, json.optString("houseId"))
        updateResultBanner(status, winnerId)
        scheduleAutoExitAfterGameEnd(status, json.optString("houseId"))
        applyUiState()
    }

    private fun buildGuessHistory(json: JSONObject): String {
        val guesses = json.optJSONArray("guesses") ?: return ""
        if (guesses.length() == 0) return ""

        val sb = StringBuilder()
        for (i in 0 until guesses.length()) {
            val item = guesses.optJSONObject(i) ?: continue
            val who = item.optString("playerId")
            val text = item.optString("guessText")
            val reply = item.optString("deepSeekResponse")
            sb.append("#").append(guesses.length() - i)
                .append(" ").append(who)
                .append(": ").append(text)
                .append(" -> ").append(reply)
                .append("\n")
        }
        return sb.toString().trim()
    }

    private fun submitGuess() {
        if (flowMode != FlowMode.IN_GAME) return
        if (houseCurrentTurnPlayerId != playerId) {
            toast(getString(R.string.msg_not_your_turn))
            return
        }
        val guess = binding.inputGuess.text.toString().trim()
        if (guess.isEmpty()) {
            toast(getString(R.string.msg_enter_guess))
            return
        }
        val riddleOwnerId = when (playerId) {
            housePlayer1Id -> housePlayer2Id
            housePlayer2Id -> housePlayer1Id
            else -> null
        }
        if (riddleOwnerId.isNullOrBlank()) return

        setStatus(getString(R.string.status_guess_submitting))
        postJson(
            functionName = "processGuess",
            body = JSONObject()
                .put("houseId", currentHouseId)
                .put("guesserPlayerId", playerId)
                .put("riddleOwnerId", riddleOwnerId)
                .put("guessText", guess),
            onSuccess = { json ->
                val mode = json.optString("mode")
                val result = json.optString("result")
                val answer = json.optString("answer")

                if (mode == "question") {
                    when (answer) {
                        "yes" -> {
                            setStatus(getString(R.string.status_guess_yes))
                            binding.textGuessFeedback.text = getString(R.string.status_guess_yes)
                        }
                        else -> {
                            setStatus(getString(R.string.status_guess_no))
                            binding.textGuessFeedback.text = getString(R.string.status_guess_no)
                        }
                    }
                } else {
                    when (result) {
                        "correct" -> {
                            setStatus(getString(R.string.status_guess_correct))
                            binding.textGuessFeedback.text = getString(R.string.status_guess_correct)
                        }
                        else -> {
                            setStatus(getString(R.string.status_guess_wrong))
                            binding.textGuessFeedback.text = getString(R.string.status_guess_wrong)
                        }
                    }
                }

                binding.inputGuess.text?.clear()
                refreshHouseState()
            }
        )
    }
    private fun pollInGameState() {
        if (flowMode != FlowMode.IN_GAME) return
        val houseId = currentHouseId ?: return
        handler.postDelayed({
            if (flowMode != FlowMode.IN_GAME) return@postDelayed
            postJson(
                functionName = "getHouseState",
                body = JSONObject().put("houseId", houseId),
                onSuccess = { json ->
                    renderHouseState(json)
                    val status = json.optJSONObject("house")?.optString("status") ?: ""
                    if (status == "in_progress") {
                        pollInGameState()
                    } else if (status == "completed") {
                        flowMode = FlowMode.IN_GAME
                    }
                },
                onError = { pollInGameState() }
            )
        }, 5000)
    }

    private fun postJson(
        functionName: String,
        body: JSONObject,
        onSuccess: (JSONObject) -> Unit,
        onError: (() -> Unit)? = null
    ) {
        val requestBody = body.toString().toRequestBody("application/json; charset=utf-8".toMediaType())
        val request = Request.Builder().url("$baseUrl/$functionName").post(requestBody).build()

        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                activity?.runOnUiThread {
                    if (_binding == null) return@runOnUiThread
                    setStatus(getString(R.string.status_network_error))
                    onError?.invoke()
                }
            }

            override fun onResponse(call: Call, response: Response) {
                response.use { resp ->
                    val raw = resp.body?.string().orEmpty()
                    activity?.runOnUiThread {
                        if (_binding == null) return@runOnUiThread
                        val json = try {
                            JSONObject(raw)
                        } catch (_: Exception) {
                            JSONObject().put("raw", raw)
                        }

                        if (!resp.isSuccessful) {
                            val errorCode = json.optString("errorCode")
                            val mapped = localizedErrorByCode(errorCode)
                            val rawError = json.optString("error")
                            val error = when {
                                mapped != null -> mapped
                                rawError.isNotBlank() -> rawError
                                json.optString("reason").isNotBlank() -> json.optString("reason")
                                json.optString("raw").isNotBlank() -> json.optString("raw").take(120)
                                else -> getString(R.string.error_request_failed_http, resp.code)
                            }
                            val retryableAutoConfirm = functionName == "confirmDepositAuto" &&
                                (errorCode == "DEPOSIT_NOT_FOUND_YET" ||
                                    errorCode == "RPC_RATE_LIMITED" ||
                                    errorCode == "AUTO_CONFIRM_FAILED")
                            setStatus(error)
                            if (!retryableAutoConfirm) {
                                toast(error)
                            }
                            if (rawError == "Player is not part of this house") {
                                currentHouseId = null
                                pendingRiddle = null
                                requiredDepositSol = null
                                flowMode = FlowMode.HOME
                                setStatus(getString(R.string.error_player_not_in_room_reset))
                                applyUiState()
                            }
                            onError?.invoke()
                            return@runOnUiThread
                        }

                        onSuccess(json)
                    }
                }
            }
        })
    }

    private fun switchLanguage(langTag: String) {
        persistUiSession()
        val pref = requireContext().getSharedPreferences(prefName, Context.MODE_PRIVATE)
        pref.edit().putString(keyPreferredLang, langTag).apply()
        AppCompatDelegate.setApplicationLocales(LocaleListCompat.forLanguageTags(langTag))
    }

    private fun localizedErrorByCode(code: String?): String? {
        return when (code) {
            "RIDDLE_NOT_MEANINGFUL" -> getString(R.string.error_riddle_not_meaningful)
            "RIDDLE_SINGLE_WORD_REQUIRED" -> getString(R.string.error_riddle_single_word)
            "NO_AVAILABLE_HOUSE" -> getString(R.string.error_no_available_house)
            "DEPOSIT_MISMATCH" -> getString(R.string.error_deposit_mismatch_retry)
            "RPC_RATE_LIMITED" -> getString(R.string.error_rpc_rate_limited_retry)
            "AUTO_CONFIRM_FAILED" -> getString(R.string.error_auto_confirm_failed_retry)
            else -> null
        }
    }

    private fun ensureDefaultLanguage() {
        val pref = requireContext().getSharedPreferences(prefName, Context.MODE_PRIVATE)
        val preferred = pref.getString(keyPreferredLang, null)
        if (preferred.isNullOrBlank()) {
            pref.edit().putString(keyPreferredLang, "en").apply()
            AppCompatDelegate.setApplicationLocales(LocaleListCompat.forLanguageTags("en"))
            return
        }
        AppCompatDelegate.setApplicationLocales(LocaleListCompat.forLanguageTags(preferred))
    }

    private fun persistUiSession() {
        val pref = requireContext().getSharedPreferences(prefName, Context.MODE_PRIVATE)
        pref.edit()
            .putString(keyFlowMode, flowMode.name)
            .putString(keyCurrentHouseId, currentHouseId)
            .putString(keyPendingRiddle, pendingRiddle)
            .putString(keyRequiredDeposit, requiredDepositSol?.toString())
            .putBoolean(keyIsCreator, isCreator)
            .apply()
    }

    private fun restoreUiSession() {
        val pref = requireContext().getSharedPreferences(prefName, Context.MODE_PRIVATE)
        val flow = pref.getString(keyFlowMode, null)
        if (!flow.isNullOrBlank()) {
            runCatching { flowMode = FlowMode.valueOf(flow) }
        }
        currentHouseId = pref.getString(keyCurrentHouseId, null)
        pendingRiddle = pref.getString(keyPendingRiddle, null)
        requiredDepositSol = pref.getString(keyRequiredDeposit, null)?.toDoubleOrNull()
        isCreator = pref.getBoolean(keyIsCreator, false)
    }

    private fun leaveCurrentHouseIfNeeded() {
        val houseId = currentHouseId ?: return
        if (!isCreator) return
        if (flowMode == FlowMode.IN_GAME) return
        val body = JSONObject()
            .put("houseId", houseId)
            .put("playerId", playerId)
            .toString()
            .toRequestBody("application/json; charset=utf-8".toMediaType())
        val request = Request.Builder()
            .url("$baseUrl/leaveHouse")
            .post(body)
            .build()
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {}
            override fun onResponse(call: Call, response: Response) {
                response.close()
            }
        })
    }

    private fun exitRoom() {
        val houseId = currentHouseId
        if (houseId.isNullOrBlank()) {
            flowMode = FlowMode.HOME
            applyUiState()
            return
        }
        setStatus(getString(R.string.status_exiting_room))
        postJson(
            functionName = "leaveHouse",
            body = JSONObject().put("houseId", houseId).put("playerId", playerId),
            onSuccess = {
                clearLocalRoomState()
                setStatus(getString(R.string.status_room_exited))
                applyUiState()
            },
            onError = {
                clearLocalRoomState()
                setStatus(getString(R.string.status_room_exited))
                applyUiState()
            }
        )
    }

    private fun clearLocalRoomState() {
        handler.removeCallbacksAndMessages(null)
        handler.removeCallbacks(autoExitRunnable)
        currentHouseId = null
        pendingRiddle = null
        requiredDepositSol = null
        housePlayer1Id = null
        housePlayer2Id = null
        houseCurrentTurnPlayerId = null
        isCreator = false
        flowMode = FlowMode.HOME
        binding.inputHouseId.text?.clear()
        binding.inputRiddle.text?.clear()
        binding.inputGuess.text?.clear()
        resultBannerKey = null
        autoExitScheduledHouseId = null
    }

    private fun setStatus(text: String) {
        if (_binding == null) return
        binding.textStatus.text = text
    }

    private fun updateResultBanner(status: String, winnerId: String?) {
        if (_binding == null) return
        if (status != "completed" || winnerId.isNullOrBlank()) {
            binding.sectionResult.visibility = View.GONE
            resultBannerKey = null
            return
        }

        val isWinner = winnerId == playerId
        binding.sectionResult.visibility = View.VISIBLE
        binding.sectionResult.setBackgroundResource(
            if (isWinner) R.drawable.bg_result_win else R.drawable.bg_result_lose
        )
        binding.textResultTitle.setTextColor(
            ContextCompat.getColor(
                requireContext(),
                if (isWinner) R.color.text_success else R.color.text_critical
            )
        )
        binding.textResultSubtitle.setTextColor(
            ContextCompat.getColor(requireContext(), R.color.text_normal)
        )
        binding.textResultTitle.text = if (isWinner) {
            getString(R.string.result_win_title)
        } else {
            getString(R.string.result_lose_title)
        }
        binding.textResultSubtitle.text = if (isWinner) {
            getString(R.string.result_win_subtitle)
        } else {
            getString(R.string.result_lose_subtitle)
        }
        binding.textTurnInfo.text = if (isWinner) {
            getString(R.string.status_result_win)
        } else {
            getString(R.string.status_result_lose)
        }
        binding.buttonSubmitGuess.isEnabled = false
        setStatus(
            if (isWinner) getString(R.string.status_result_win) else getString(R.string.status_result_lose)
        )

        val newKey = "$status:$winnerId:$playerId"
        if (resultBannerKey != newKey) {
            resultBannerKey = newKey
            animateResultBanner(isWinner)
        }
    }

    private fun animateResultBanner(isWinner: Boolean) {
        if (_binding == null) return
        binding.sectionResult.alpha = 0f
        binding.sectionResult.translationY = 28f
        val reveal = AnimatorSet().apply {
            playTogether(
                ObjectAnimator.ofFloat(binding.sectionResult, View.ALPHA, 0f, 1f),
                ObjectAnimator.ofFloat(binding.sectionResult, View.TRANSLATION_Y, 28f, 0f)
            )
            duration = 480
            interpolator = AccelerateDecelerateInterpolator()
        }

        val accent = if (isWinner) {
            AnimatorSet().apply {
                playTogether(
                    ObjectAnimator.ofFloat(binding.textResultTitle, View.SCALE_X, 1f, 1.1f, 1f),
                    ObjectAnimator.ofFloat(binding.textResultTitle, View.SCALE_Y, 1f, 1.1f, 1f)
                )
                duration = 520
                interpolator = AccelerateDecelerateInterpolator()
            }
        } else {
            ObjectAnimator.ofFloat(
                binding.sectionResult,
                View.TRANSLATION_X,
                0f, 12f, -10f, 8f, -5f, 0f
            ).apply {
                duration = 560
                interpolator = AccelerateDecelerateInterpolator()
            }
        }

        AnimatorSet().apply {
            playSequentially(reveal, accent)
            start()
        }
    }

    private fun scheduleAutoExitAfterGameEnd(status: String, houseId: String) {
        if (status != "completed") {
            autoExitScheduledHouseId = null
            handler.removeCallbacks(autoExitRunnable)
            return
        }
        if (houseId.isBlank()) return
        if (autoExitScheduledHouseId == houseId) return

        autoExitScheduledHouseId = houseId
        setStatus(getString(R.string.status_auto_exit_after_result))
        handler.removeCallbacks(autoExitRunnable)
        handler.postDelayed(autoExitRunnable, 4200)
    }

    private fun toast(text: String) {
        Toast.makeText(requireContext(), text, Toast.LENGTH_SHORT).show()
    }

    private fun loadOrCreatePlayerId(): String {
        val pref = requireContext().getSharedPreferences(prefName, Context.MODE_PRIVATE)
        val existing = pref.getString(keyPlayerId, null)?.trim().orEmpty()
        if (existing.isNotBlank()) {
            if (shortIdRegex.matches(existing)) {
                val normalized = existing.uppercase()
                if (normalized != existing) {
                    pref.edit().putString(keyPlayerId, normalized).apply()
                }
                return normalized
            }
        }

        val newId = randomShortId()
        pref.edit().putString(keyPlayerId, newId).apply()
        return newId
    }

    private fun randomShortId(): String {
        val sb = StringBuilder(5)
        repeat(5) {
            val idx = Random.nextInt(shortIdAlphabet.length)
            sb.append(shortIdAlphabet[idx])
        }
        return sb.toString()
    }

    private fun canonicalizeShortId(raw: String): String {
        val trimmed = raw.trim()
        return if (shortIdRegex.matches(trimmed)) trimmed.uppercase() else ""
    }

    private fun updatePayButtonLabel() {
        val amount = when (flowMode) {
            FlowMode.JOIN_DEPOSIT -> requiredDepositSol
            FlowMode.CREATE_DEPOSIT -> {
                binding.inputDepositAmount.text?.toString()?.trim()?.toDoubleOrNull() ?: requiredDepositSol
            }
            else -> null
        }
        val normalized = amount?.takeIf { it > 0.0 }?.let { formatSol(it) }
        binding.buttonConfirmDepositAndPay.text = when {
            flowMode == FlowMode.JOIN_DEPOSIT && normalized != null ->
                getString(R.string.confirm_payment_with_amount, normalized)
            flowMode == FlowMode.CREATE_DEPOSIT && normalized != null ->
                getString(R.string.confirm_deposit_and_pay_with_amount, normalized)
            flowMode == FlowMode.JOIN_DEPOSIT ->
                getString(R.string.confirm_payment)
            else ->
                getString(R.string.confirm_deposit_and_pay)
        }
    }

    private fun formatSol(value: Double): String {
        return String.format(java.util.Locale.US, "%.9f", value)
            .trimEnd('0')
            .trimEnd('.')
    }

    override fun onDestroyView() {
        persistUiSession()
        val activity = activity
        if (activity != null && activity.isFinishing && !activity.isChangingConfigurations) {
            leaveCurrentHouseIfNeeded()
        }
        handler.removeCallbacksAndMessages(null)
        super.onDestroyView()
        _binding = null
    }
}
