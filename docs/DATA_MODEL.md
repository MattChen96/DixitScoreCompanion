# DATA MODEL

Canonical data structures used by the backend. Every field is served
as JSON over REST and over the WebSocket `game` payload, except
`recovery_token` which is **only** returned once by `POST /join_game`
and stripped from every other projection (`game_wire`).

Two markers are used throughout this document:

* `[current]` — field exists in the code today.
* `[target]` — field is planned (`TARGET_STATE.md`) and **not yet**
  implemented.

See `CURRENT_STATE.md` §1 and `TARGET_STATE.md` §1 for the game-flow
context.

**Note:** There is no `scoring_step` field on `Game`. The client
distinguishes **base** vs **bonus** scoring UIs from the current phase
(`SCORE_BASE` vs `SCORE_BONUS`).

---

## 1. Player

| Field              | Type             | Status   | Description |
|--------------------|------------------|----------|-------------|
| `id`               | `str`            | current  | 8-char lowercase hex (uuid4 prefix). Stable for the life of the game. |
| `nickname`         | `str`            | current  | 1–16 chars. Trimmed at the request boundary. Display name only — not used for identity. |
| `score`            | `int`            | current  | Cumulative across rounds. Never reset during a game; only increments (or decrements, under `high_risk`) during `SCORE_BASE` / `SCORE_BONUS`. |
| `card_played`      | `int \| null`    | current  | Card number this player declared this round. Must be unique across all players during `TURN_SUBMISSION` declaration step; cleared on round reset. |
| `votes`            | `list[int]`      | current  | Card numbers the player voted this round. Length 0, 1, or 2 (capped by `Game.votes_per_player`). Duplicates are rejected; own card is rejected. Empty for the narrator. Cleared on round reset. |
| `connected`        | `bool`           | current  | Liveness flag. `true` on join and on any inbound event; flipped to `false` by the heartbeat task after ~45 s of silence. Players are only removed explicitly by the host (`POST /remove_player`). |
| `skipped`          | `bool`           | current  | Set by the host (`POST /skip_player`) for the **current round only**; excludes the player from declaration/voting/scoring checks. Reset to `false` at round reset. |
| `last_seen`        | `float`          | current  | Unix timestamp (seconds). Updated by `ping`, `reconnect`, `submit_card`, `submit_vote`, `update_vote`, `confirm_narrator`, and other player-touching actions. |
| `recovery_token`   | `str`            | current  | Server-generated (uuid4 hex). **Returned only by `POST /join_game` and `POST /claim_rejoin`** (the latter rotates it, invalidating the old device); stripped by `game_wire` from every other response and every WebSocket broadcast. Stored by the client in `localStorage` and replayed on the WS `reconnect` event. |

Minimum Player shape required for any future state to remain valid:

* `id`, `nickname`, `connected`, `score`, `votes`.

---

## 2. Game

| Field                    | Type              | Status   | Description |
|--------------------------|-------------------|----------|-------------|
| `id`                     | `str`             | current  | 8-char uppercase hex (uuid4 prefix). |
| `phase`                  | `GamePhase` (enum as string) | current | One of the nine phases from `GAME_FLOW.md` §2. Serialized as the string value (e.g. `"TURN_SUBMISSION"`). |
| `submission_step`        | `SubmissionStep \| null` (enum as string) | current | Sub-step within `TURN_SUBMISSION` phase: `"declaration"` or `"voting"`. `null` when not in `TURN_SUBMISSION`. Auto-advances from declaration to voting when all cards validated. |
| `players`                | `list[Player]`    | current  | Insertion order = join order. |
| `host_id`                | `str \| null`     | current  | Set to the first joiner; may change via `POST /transfer_host` or automatic failover. The host (and any co-host) can trigger `POST /next_phase`; only the host can `start_game`, `set_narrator_queue`, `set_cohost`, `transfer_host`. |
| `cohost_ids`             | `list[str]`       | current  | Co-hosts (any number, nomination order). Each can `next_phase`, `skip_player`, `remove_player` (not the host, not themselves) and step down via `POST /set_cohost`. |
| `previous_host_id`       | `str \| null`     | current  | Set when the host was replaced automatically; if that player pings/reconnects they regain host and the replacement becomes co-host. Cleared by a manual transfer or removal. |
| `host_check_deadline`    | `float \| null`   | current  | Unix time. Set 90 s after the host goes silent; the host must press "Sono qui" (`POST /host_alive`) before it expires or the role passes on. |
| `narrator_id`            | `str \| null`     | current  | Set by the host in `SELECT_NARRATOR` (`POST /select_narrator`); cleared on round reset. |
| `narrator_confirmed`     | `bool`            | current  | `False` after `select_narrator`; set `True` by the designated narrator via `POST /confirm_narrator`. Host can advance `SELECT_NARRATOR → TURN_SUBMISSION` with `/next_phase` only when this is `True`. Cleared on round reset. |
| `cards_on_table`         | `list[int]`       | current  | Submission order. Cleared on round reset. |
| `ruleset`                | `str`             | current  | Scoring ruleset (`"standard"` \| `"high_risk"` \| `"casual"`). Default `"standard"`. Immutable after game creation. |
| `score_base_applied`     | `bool`            | current  | Idempotency guard: has base scoring been applied this round? |
| `score_bonus_applied`    | `bool`            | current  | Idempotency guard: has bonus scoring been applied this round? |
| `votes_per_player`       | `int`             | current  | Max votes a non-narrator player may cast (1 or 2). Set at game creation (`POST /create_game {votes_per_player}`). Default `1`. Exposed in every broadcast so the frontend can render the vote grid correctly. |
| `last_base_delta`        | `dict[str, int]`  | current  | Per-player point change from the last `SCORE_BASE` application, keyed by `player_id`. Populated by the rules engine; cleared on round reset. Used for the base scoring UI. |
| `last_bonus_delta`       | `dict[str, int]`  | current  | Per-player point change from the last `SCORE_BONUS` application, keyed by `player_id`. Populated by the rules engine; cleared on round reset. Used for the bonus scoring UI. |
| `qr_code`                | `str \| null`     | current  | Base64 PNG data URI (`data:image/png;base64,...`) for a QR code linking to `{request_base_url}/join/{game_id}` (fallback: `https://{DIXIT_APP_DOMAIN}/join/{game_id}`). Set once at game creation; `null` only if generation failed. **Stripped by `game_wire`** — never included in WS broadcasts or any REST response other than `POST /create_game`. |

---

## 3. Computed wire-only fields

These are **not** on the Pydantic `Game` / `Player` models; they are
added by `backend/routes/websocket.py:game_wire` to every outbound
projection (merged into the `game` object after
`model_dump` strips `recovery_token`):

| Field                | Type                 | Status  | Description |
|----------------------|----------------------|---------|-------------|
| `available_actions`  | `list[str]`          | current | Action names currently legal (e.g. `["submit_card", "next_phase"]`). Computed by `game_service.available_actions`. Clients check this to enable/disable buttons. |
| `card_range`         | `{min: int, max: int}` | current | Allowed card-number range (`1..84` for classic Dixit). Computed from `backend/models/constants.py`. |

All other fields in the wire `game` object come from the serialized
`Game` model (including `last_base_delta`, `last_bonus_delta`,
`narrator_confirmed`, etc.).

---

## 4. Environment variables

| Variable           | Default       | Description |
|--------------------|---------------|-------------|
| `DIXIT_APP_DOMAIN` | `"localhost"` | Fallback domain for the QR URL (`https://{domain}/join/{game_id}`), used only when the request base URL is not available. |

---

## 5. In-memory store

```python
# backend/store.py
games: dict[str, Game] = {}

def get_game(game_id: str) -> Game | None: ...
def set_game(game_id: str, game: Game) -> None: ...
def delete_game(game_id: str) -> None: ...
```

* One dictionary per process. Not thread-safe and does not need to be
  (FastAPI runs handlers on a single asyncio loop and all mutations are
  short synchronous blocks).
* No persistence. Process restart wipes every game.
* Rejoin codes (host-generated QR, see `API_SPECS.md` §1.3.3) are kept in a
  separate module-level dict in `game_service` (`code -> (game_id, player_id,
  expires_at)`, TTL 300 s, single use). They are deliberately **not** part of
  `Game`/`Player`, so they never reach `game_wire`.

---

## 5. Validation conventions (Pydantic)

* All models use `extra="forbid"` — unknown fields are rejected.
* `game_id`, `player_id`, `narrator_id`: 1–32 chars, hex
  (`[A-Fa-f0-9]`).
* `nickname`: 1–16 chars (whitespace stripped at the request boundary).
* `card_number`: integer in `[MIN_CARD_NUMBER, MAX_CARD_NUMBER]` =
  `[1, 84]`.

---

## 6. Lifecycle summary

* **Create**: `POST /create_game {ruleset?, votes_per_player?}` → new
  `Game` in `LOBBY`.
* **Join**: `POST /join_game` → appends a `Player`; first joiner becomes
  `host_id`.
* **Round reset** (`NEXT_ROUND → SELECT_NARRATOR`) clears:
  * every `Player.card_played`
  * every `Player.votes`
  * `Game.cards_on_table`
  * `Game.score_base_applied`, `Game.score_bonus_applied`
  * `Game.last_base_delta`, `Game.last_bonus_delta`
  * `Game.narrator_id` and `Game.narrator_confirmed`
* **Preserved across rounds**: `Player.score`, `Game.players`,
  `Game.host_id`, `Game.ruleset`, `Game.votes_per_player`.
