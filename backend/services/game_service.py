"""
Game service layer.

The only place that mutates game state. Validates inputs against the current
phase, delegates phase transitions to :mod:`backend.services.state_machine`,
and scoring to the rules engine (:mod:`backend.rules.rules_loader`).
"""

import base64
import io
import os
import time
import uuid
from typing import Optional

import qrcode

from backend import store
from backend.models.constants import MAX_CARD_NUMBER, MIN_CARD_NUMBER
from backend.models.game import Game, Player
from backend.models.game_phase import GamePhase, SubmissionStep
from backend.rules.base_rules import RulesEngine
from backend.rules.rules_loader import load_rules
from backend.services.state_machine import advance_phase_by_host, transition_phase

# Per-ruleset engine cache. Rulesets are stateless (they only read point
# values from their JSON config), so a single instance per name is safe
# and avoids re-reading the config on every next_phase call.
_engine_cache: dict[str, RulesEngine] = {}


def _engine_for(game: Game) -> RulesEngine:
    """Return the rules engine for a game, loading on first use.

    Uses ``Game.ruleset`` — set at creation and immutable thereafter —
    so a game started with ``"high_risk"`` scores using ``HighRiskRules``
    and never gets silently downgraded to standard rules.
    """
    engine = _engine_cache.get(game.ruleset)
    if engine is None:
        engine = load_rules(game.ruleset)
        _engine_cache[game.ruleset] = engine
    return engine

# WebSocket "game_error" payload used when two players play the same card.
DUPLICATE_CARDS_ERROR = "duplicate_cards"
DUPLICATE_CARDS_MESSAGE = (
    "Two or more players selected the same card. Please re-enter your cards."
)


class DuplicateCardError(Exception):
    """Raised when a card declaration collides with a card already declared.

    The service has already reset the declarations (cleared every ``card_played``
    and ``cards_on_table``) before raising. ``self.game`` is the post-reset state.
    The phase remains TURN_SUBMISSION with submission_step=declaration.
    """

    def __init__(self, game: "Game") -> None:
        super().__init__(DUPLICATE_CARDS_MESSAGE)
        self.game = game
        self.error = DUPLICATE_CARDS_ERROR


def _reset_declarations(game: Game) -> None:
    """Invalidate declarations: clear card_played and cards_on_table.
    
    The phase stays TURN_SUBMISSION with submission_step=declaration.
    Does NOT clear votes (they shouldn't exist at this point anyway).
    """
    for p in game.players:
        p.card_played = None
    game.cards_on_table.clear()


def _reset_round_after_next(game: Game) -> None:
    """Clear per-round fields on NEXT_ROUND → TURN_SUBMISSION.

    This is round lifecycle, not scoring — it runs after both scoring
    passes have already been applied and prepares a fresh round. Keeping
    it here (rather than in the rules engine) avoids widening the
    engine's surface area for logic that isn't rule-dependent.

    Note: narrator_id is NOT cleared here; it is rotated from
    narrator_queue in next_phase after this function returns.
    """
    for p in game.players:
        p.card_played = None
        p.votes.clear()
        p.connected = True
        p.skipped = False
    game.cards_on_table.clear()
    game.score_base_applied = False
    game.score_bonus_applied = False
    game.last_base_delta.clear()
    game.last_bonus_delta.clear()
    game.submission_step = None


def _has_duplicate_cards(game: Game) -> bool:
    cards = [p.card_played for p in game.players if p.card_played is not None]
    return len(cards) != len(set(cards))


def _require_game(game_id: str) -> Game:
    game = store.get_game(game_id)
    if game is None:
        raise ValueError("Game not found")
    return game


def _require_player(game: Game, player_id: str) -> Player:
    for p in game.players:
        if p.id == player_id:
            return p
    raise ValueError("Player not found")


def _require_not_skipped(player: Player) -> None:
    if player.skipped:
        raise ValueError("The host skipped you for this round")


def _require_phase(game: Game, expected: GamePhase, action: str) -> None:
    if game.phase != expected:
        raise ValueError(
            f"{action} is only allowed in {expected.value} phase; "
            f"current phase is {game.phase.value}."
        )


def _require_card_number(card_number: int) -> None:
    if card_number < MIN_CARD_NUMBER or card_number > MAX_CARD_NUMBER:
        raise ValueError(
            f"card_number must be between {MIN_CARD_NUMBER} and {MAX_CARD_NUMBER}, "
            f"got {card_number}."
        )


def _generate_qr_code(game_id: str, base_url: Optional[str] = None) -> str:
    """Return a base64 PNG data URI for a QR code linking to the game lobby.

    The URL encoded in the QR is ``https://{domain}/join/{game_id}`` where
    ``domain`` is read from the ``DIXIT_APP_DOMAIN`` environment variable
    (defaults to ``"localhost"`` for local development).

    The returned string starts with ``data:image/png;base64,`` and can be
    used directly as an ``<img src="...">`` attribute.
    """
    if base_url:
        # Same origin the client used (matches the "copy link" URL in the UI).
        url = f"{base_url.rstrip('/')}/join/{game_id}"
    else:
        domain = os.environ.get("DIXIT_APP_DOMAIN", "localhost")
        url = f"https://{domain}/join/{game_id}"
    img = qrcode.make(url)
    buffer = io.BytesIO()
    img.save(buffer, format="PNG")
    encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
    return f"data:image/png;base64,{encoded}"


def create_game(ruleset: str = "standard", votes_per_player: int = 1) -> Game:
    # Fail fast on an unknown ruleset name so we never create a game
    # that would later fail at start or scoring time. The resulting
    # engine is cached for subsequent _engine_for(game) calls.
    _engine_cache.setdefault(ruleset, load_rules(ruleset))
    # Odyssey always uses 2 votes per player regardless of what the client sends.
    if ruleset == "odyssey":
        votes_per_player = 2
    if votes_per_player not in (1, 2):
        raise ValueError("votes_per_player must be 1 or 2")

    game_id = uuid.uuid4().hex[:8].upper()
    game = Game(id=game_id, ruleset=ruleset, votes_per_player=votes_per_player)
    game.qr_code = _generate_qr_code(game_id)
    store.set_game(game_id, game)
    return game


def _update_card_range(game: Game) -> None:
    """Update card_range based on the current number of players."""
    num_players = len(game.players)
    game.card_range = {"min": 1, "max": max(num_players, 1)}


def create_game_with_host(
    nickname: str,
    ruleset: str = "standard",
    votes_per_player: int = 1,
    base_url: Optional[str] = None,
) -> tuple[Game, Player]:
    """Create a new game and add the creator as the first player (host)."""
    _engine_cache.setdefault(ruleset, load_rules(ruleset))
    # Odyssey always uses 2 votes per player regardless of what the client sends.
    if ruleset == "odyssey":
        votes_per_player = 2
    if votes_per_player not in (1, 2):
        raise ValueError("votes_per_player must be 1 or 2")

    game_id = uuid.uuid4().hex[:8].upper()
    game = Game(id=game_id, ruleset=ruleset, votes_per_player=votes_per_player)
    game.qr_code = _generate_qr_code(game_id, base_url)

    player_id = uuid.uuid4().hex[:8]
    player = Player(id=player_id, nickname=nickname)
    game.host_id = player_id
    game.players.append(player)
    _update_card_range(game)
    store.set_game(game_id, game)
    return game, player


def get_game(game_id: str) -> Optional[Game]:
    return store.get_game(game_id)


def join_game(game_id: str, nickname: str) -> tuple[Game, Player]:
    game = _require_game(game_id)
    if game.phase != GamePhase.LOBBY:
        raise ValueError("Game has already started")
    if any(p.nickname == nickname for p in game.players):
        raise ValueError("Nickname already taken")

    player_id = uuid.uuid4().hex[:8]
    player = Player(id=player_id, nickname=nickname)

    if not game.players:
        game.host_id = player_id

    game.players.append(player)
    _update_card_range(game)
    return game, player


def start_game(game_id: str, requester_id: str) -> Game:
    game = _require_game(game_id)
    if requester_id != game.host_id:
        raise ValueError("Only the host can start the game")
    if game.phase != GamePhase.LOBBY:
        raise ValueError("Game has already started")
    if len(game.players) < 3:
        raise ValueError("At least 3 players required")

    # Load the rules engine for this game at start time. create_game
    # already validated the name, but pre-warming here binds the chosen
    # ruleset to the active session and makes subsequent scoring a
    # straight cache hit.
    _engine_for(game)

    transition_phase(game, requester_id, GamePhase.NARRATOR_ORDERING)
    return game


def set_narrator_queue(game_id: str, requester_id: str, narrator_ids: list[str]) -> Game:
    """Set the narrator rotation order for the whole game (NARRATOR_ORDERING phase).

    Validates that narrator_ids contains all players exactly once, sets the
    narrator_queue, and auto-transitions the game to TURN_SUBMISSION with
    the first player as narrator.
    """
    game = _require_game(game_id)
    if requester_id != game.host_id:
        raise ValueError("Only the host can set the narrator order")
    _require_phase(game, GamePhase.NARRATOR_ORDERING, "Setting narrator queue")

    player_ids = {p.id for p in game.players}
    if len(narrator_ids) != len(game.players):
        raise ValueError(
            f"narrator_ids must include all {len(game.players)} players"
        )
    if len(narrator_ids) != len(set(narrator_ids)):
        raise ValueError("narrator_ids must not contain duplicates")
    if set(narrator_ids) != player_ids:
        raise ValueError("narrator_ids must contain exactly the IDs of all current players")

    game.narrator_queue = list(narrator_ids)
    game.narrator_queue_index = 0
    game.narrator_id = narrator_ids[0]
    # Auto-transition to TURN_SUBMISSION
    transition_phase(game, requester_id, GamePhase.TURN_SUBMISSION)
    game.submission_step = SubmissionStep.DECLARATION
    store.set_game(game_id, game)
    return game


def next_phase(game_id: str, requester_id: str) -> Game:
    game = _require_game(game_id)

    old_phase = game.phase

    # TURN_SUBMISSION can only advance to REVEAL_VOTES when in voting sub-step
    # and all non-narrator players have voted.
    if old_phase == GamePhase.TURN_SUBMISSION:
        if game.submission_step != SubmissionStep.VOTING:
            raise ValueError(
                "Cannot advance to reveal: voting phase has not started yet"
            )
        all_voters = [
            p for p in game.players if p.id != game.narrator_id and not p.skipped
        ]
        if not all_voters or not all(len(p.votes) >= 1 for p in all_voters):
            raise ValueError(
                "Cannot advance to reveal: not all players have voted"
            )

    advance_phase_by_host(game, requester_id)
    new_phase = game.phase

    # Clear submission_step when leaving TURN_SUBMISSION
    if old_phase == GamePhase.TURN_SUBMISSION and new_phase == GamePhase.REVEAL_VOTES:
        game.submission_step = None

    if new_phase == GamePhase.SCORING:
        _engine_for(game).calculate_scores(game)
    elif old_phase == GamePhase.LEADERBOARD and new_phase == GamePhase.NEXT_ROUND:
        # Auto-advance: NEXT_ROUND is internal, jump straight to TURN_SUBMISSION
        _reset_round_after_next(game)
        if game.narrator_queue:
            game.narrator_queue_index = (
                game.narrator_queue_index + 1
            ) % len(game.narrator_queue)
            game.narrator_id = game.narrator_queue[game.narrator_queue_index]
        game.submission_step = SubmissionStep.DECLARATION
        transition_phase(game, requester_id, GamePhase.TURN_SUBMISSION)
    elif old_phase == GamePhase.NEXT_ROUND and new_phase == GamePhase.TURN_SUBMISSION:
        # Fallback if next_phase is called directly from NEXT_ROUND
        _reset_round_after_next(game)
        if game.narrator_queue:
            game.narrator_queue_index = (
                game.narrator_queue_index + 1
            ) % len(game.narrator_queue)
            game.narrator_id = game.narrator_queue[game.narrator_queue_index]
        game.submission_step = SubmissionStep.DECLARATION

    return game


def _all_active_declared(game: Game) -> bool:
    """Check if all players have declared a card."""
    players = [p for p in game.players if not p.skipped]
    return bool(players) and all(p.card_played is not None for p in players)


def _try_advance_to_voting(game: Game) -> bool:
    """Attempt to auto-advance from declaration to voting sub-step.
    
    Returns True if advancement occurred, False otherwise.
    Raises DuplicateCardError if duplicate cards are detected.
    """
    if game.phase != GamePhase.TURN_SUBMISSION:
        return False
    if game.submission_step != SubmissionStep.DECLARATION:
        return False
    if not _all_active_declared(game):
        return False
    
    # All players declared - validate no duplicates
    if _has_duplicate_cards(game):
        _reset_declarations(game)
        raise DuplicateCardError(game)
    
    # Success - auto-advance to voting
    game.submission_step = SubmissionStep.VOTING
    return True


def submit_card(game_id: str, player_id: str, card_number: int) -> Game:
    """Declare which card the player has played (TURN_SUBMISSION declaration step).
    
    When all active players have declared, validates that all cards are unique.
    If duplicates exist, resets all declarations and raises DuplicateCardError.
    If validation succeeds, auto-advances to the voting sub-step.
    """
    _require_card_number(card_number)
    game = _require_game(game_id)

    # Validate against the game's dynamic card range
    cr = game.card_range
    if card_number < cr["min"] or card_number > cr["max"]:
        raise ValueError(
            f"card_number must be between {cr['min']} and {cr['max']} "
            f"for this game, got {card_number}."
        )

    # Must be in TURN_SUBMISSION phase with declaration sub-step
    if game.phase != GamePhase.TURN_SUBMISSION:
        raise ValueError(
            f"Declaring a card is only allowed in TURN_SUBMISSION phase; "
            f"current phase is {game.phase.value}."
        )
    if game.submission_step != SubmissionStep.DECLARATION:
        raise ValueError(
            "Declaring a card is only allowed in the declaration step; "
            "currently in voting step."
        )

    player = _require_player(game, player_id)
    _require_not_skipped(player)
    if player.card_played is not None:
        raise ValueError("This player has already declared a card this round")

    player.card_played = card_number
    game.cards_on_table.append(card_number)
    
    # Try to auto-advance to voting (will validate uniqueness)
    _try_advance_to_voting(game)
    
    return game


def submit_vote(game_id: str, player_id: str, card_number: int) -> Game:
    """Add a single vote to the player's vote list.

    Can be called up to ``Game.votes_per_player`` times per player per round.
    Votes remain editable until the host advances the phase.
    """
    _require_card_number(card_number)
    game = _require_game(game_id)
    
    # Must be in TURN_SUBMISSION phase with voting sub-step
    if game.phase != GamePhase.TURN_SUBMISSION:
        raise ValueError(
            f"Voting is only allowed in TURN_SUBMISSION phase; "
            f"current phase is {game.phase.value}."
        )
    if game.submission_step != SubmissionStep.VOTING:
        raise ValueError(
            "Voting is only allowed in the voting step; "
            "currently in declaration step."
        )

    if not game.cards_on_table:
        raise ValueError("There are no cards on the table to vote for yet")

    player = _require_player(game, player_id)
    _require_not_skipped(player)
    if player.id == game.narrator_id:
        raise ValueError("Narrator cannot vote")
    if len(player.votes) >= game.votes_per_player:
        raise ValueError(
            f"This player has already cast {game.votes_per_player} vote(s) this round"
        )
    if card_number in player.votes:
        raise ValueError("You cannot vote for the same card twice")
    if card_number not in game.cards_on_table:
        raise ValueError(
            "Vote must be for a card that is on the table "
            "(one of the submitted card numbers)."
        )
    if card_number == player.card_played:
        raise ValueError("You cannot vote for your own card")

    player.votes.append(card_number)
    return game


def update_vote(game_id: str, player_id: str, card_numbers: list[int]) -> Game:
    """Replace a player's vote list entirely (for editing or multi-vote confirmation).

    Accepts 1 or 2 card numbers (up to ``Game.votes_per_player``). Replaces any
    previously submitted votes atomically. Votes stay editable until the host
    advances the phase.
    """
    for card_number in card_numbers:
        _require_card_number(card_number)
    game = _require_game(game_id)
    
    # Must be in TURN_SUBMISSION phase with voting sub-step
    if game.phase != GamePhase.TURN_SUBMISSION:
        raise ValueError(
            f"Updating votes is only allowed in TURN_SUBMISSION phase; "
            f"current phase is {game.phase.value}."
        )
    if game.submission_step != SubmissionStep.VOTING:
        raise ValueError(
            "Updating votes is only allowed in the voting step; "
            "currently in declaration step."
        )

    if not game.cards_on_table:
        raise ValueError("There are no cards on the table to vote for yet")
    if not card_numbers:
        raise ValueError("At least one vote is required")
    if len(card_numbers) > game.votes_per_player:
        raise ValueError(
            f"Cannot cast more than {game.votes_per_player} vote(s) per player"
        )
    if len(card_numbers) != len(set(card_numbers)):
        raise ValueError("You cannot vote for the same card twice")

    player = _require_player(game, player_id)
    _require_not_skipped(player)
    if player.id == game.narrator_id:
        raise ValueError("Narrator cannot vote")
    for card_number in card_numbers:
        if card_number not in game.cards_on_table:
            raise ValueError(
                "Vote must be for a card that is on the table "
                "(one of the submitted card numbers)."
            )
        if card_number == player.card_played:
            raise ValueError("You cannot vote for your own card")

    player.votes = list(card_numbers)
    return game


# ---------------------------------------------------------------------------
# Available actions (sent to clients on every broadcast)
# ---------------------------------------------------------------------------


def available_actions(game: Game) -> list[str]:
    """Return the game-level actions currently available.

    This is broadcast inside every ``game_wire`` payload so the frontend
    never needs to replicate phase-transition conditions, active-player
    counts, or ruleset constants. The list is game-level (not per-player);
    the frontend layers identity checks (is the current player the host?)
    on top where needed.

    Action names map 1-to-1 to API call names:
    * ``"start_game"``        — LOBBY, ≥3 players present
    * ``"set_narrator_queue"`` — NARRATOR_ORDERING phase, host only
    * ``"submit_card"``       — TURN_SUBMISSION phase, declaration sub-step
    * ``"submit_vote"``       — TURN_SUBMISSION phase, voting sub-step
    * ``"next_phase"``        — host may advance; all round conditions satisfied
    """
    actions: list[str] = []
    phase = game.phase

    if phase == GamePhase.LOBBY:
        if len(game.players) >= 3:
            actions.append("start_game")

    elif phase == GamePhase.NARRATOR_ORDERING:
        actions.append("set_narrator_queue")

    elif phase == GamePhase.TURN_SUBMISSION:
        if game.submission_step == SubmissionStep.DECLARATION:
            actions.append("submit_card")
            # No next_phase in declaration - auto-advances when all cards validated
        elif game.submission_step == SubmissionStep.VOTING:
            actions.append("submit_vote")
            actions.append("update_vote")
            all_voters = [
                p for p in game.players if p.id != game.narrator_id and not p.skipped
            ]
            if all_voters and all(len(p.votes) >= 1 for p in all_voters):
                actions.append("next_phase")

    elif phase in (
        GamePhase.REVEAL_VOTES,
        GamePhase.REVEAL_NARRATOR,
        GamePhase.SCORING,
        GamePhase.LEADERBOARD,
    ):
        actions.append("next_phase")

    return actions


# ---------------------------------------------------------------------------
# Host player management (skip for the current round / remove for good)
# ---------------------------------------------------------------------------

# Phases in which the host may remove a player: from TURN_SUBMISSION onwards.
_REMOVE_PLAYER_PHASES = frozenset(
    {
        GamePhase.TURN_SUBMISSION,
        GamePhase.REVEAL_VOTES,
        GamePhase.REVEAL_NARRATOR,
        GamePhase.SCORING,
        GamePhase.LEADERBOARD,
        GamePhase.NEXT_ROUND,
    }
)
# Subset where the round has not been scored yet: removing a player there
# restarts the round (declarations/votes are cleared).
_UNSCORED_ROUND_PHASES = frozenset(
    {GamePhase.TURN_SUBMISSION, GamePhase.REVEAL_VOTES, GamePhase.REVEAL_NARRATOR}
)


def skip_player(game_id: str, requester_id: str, target_id: str) -> Game:
    """Host-only: exclude a player from the CURRENT round (declaration, voting,
    scoring). The flag is cleared automatically when the next round starts.

    May raise ``DuplicateCardError`` (like ``submit_card``) when skipping
    completes the declaration step and the declared cards collide.
    """
    game = _require_game(game_id)
    if not _is_host_or_cohost(game, requester_id):
        raise ValueError("Only the host or co-host can skip a player")
    _require_phase(game, GamePhase.TURN_SUBMISSION, "Skipping a player")
    target = _require_player(game, target_id)
    if target.id == game.narrator_id:
        raise ValueError("The narrator cannot be skipped; remove the player instead")
    if target.id == game.host_id:
        raise ValueError("The host cannot be skipped")
    if target.id == requester_id:
        raise ValueError("You cannot skip yourself")

    target.skipped = True
    _try_advance_to_voting(game)
    return game


def remove_player(game_id: str, requester_id: str, target_id: str) -> Game:
    """Host-only: remove a player from the game for good.

    The player leaves ``players`` and ``narrator_queue``. If the round has not
    been scored yet it restarts (declaration step, no cards/votes) because the
    card range depends on the number of players.
    """
    game = _require_game(game_id)
    if not _is_host_or_cohost(game, requester_id):
        raise ValueError("Only the host or co-host can remove a player")
    in_lobby = game.phase == GamePhase.LOBBY
    if not in_lobby and game.phase not in _REMOVE_PLAYER_PHASES:
        raise ValueError("Players cannot be removed during narrator ordering")
    target = _require_player(game, target_id)
    if target.id == game.host_id:
        raise ValueError("The host cannot be removed")
    if target.id == requester_id:
        raise ValueError("You cannot remove yourself from the game")
    # In the lobby fewer than 3 players is fine (start_game enforces the minimum).
    if not in_lobby and len(game.players) <= 3:
        raise ValueError("At least 3 players required")

    _apply_player_removal(game, target)
    return game


def _is_host_or_cohost(game: Game, player_id: str) -> bool:
    return player_id == game.host_id or player_id in game.cohost_ids


def _apply_player_removal(game: Game, target: Player) -> None:
    """Remove ``target`` from the game and repair narrator queue / round state.

    Works in every phase. Callers are responsible for permission checks and
    for the minimum-players rule.
    """
    was_narrator = target.id == game.narrator_id
    if target.id in game.cohost_ids:
        game.cohost_ids.remove(target.id)
    if game.previous_host_id == target.id:
        game.previous_host_id = None
    game.players.remove(target)
    game.last_base_delta.pop(target.id, None)
    game.last_bonus_delta.pop(target.id, None)

    if target.id in game.narrator_queue:
        removed_idx = game.narrator_queue.index(target.id)
        game.narrator_queue.pop(removed_idx)
        if removed_idx < game.narrator_queue_index:
            game.narrator_queue_index -= 1
        # removed_idx == index: the index now points at the player who followed.
    _update_card_range(game)

    if game.phase in _UNSCORED_ROUND_PHASES:
        if was_narrator and game.narrator_queue:
            game.narrator_queue_index %= len(game.narrator_queue)
            game.narrator_id = game.narrator_queue[game.narrator_queue_index]
            new_narrator = _require_player(game, game.narrator_id)
            new_narrator.skipped = False
        for p in game.players:
            p.card_played = None
            p.votes.clear()
        game.cards_on_table.clear()
        game.submission_step = SubmissionStep.DECLARATION
        # Administrative reset (same idea as the duplicate-cards reset):
        # intentionally bypasses ALLOWED_TRANSITIONS.
        game.phase = GamePhase.TURN_SUBMISSION
    elif was_narrator and game.narrator_queue:
        # Round already scored: the next round's rotation (index + 1) must land
        # on the player who followed the removed narrator.
        game.narrator_queue_index = (
            game.narrator_queue_index - 1
        ) % len(game.narrator_queue)
        game.narrator_id = None


# ---------------------------------------------------------------------------
# Host roles: co-host, host transfer, automatic failover
# ---------------------------------------------------------------------------

# Silence (no ping/action) after which the host is asked "are you still there?"
HOST_SILENCE_S = 90
# Time the host then has to confirm explicitly before the role is passed on.
HOST_CONFIRM_S = 90


def set_cohost(
    game_id: str, requester_id: str, target_id: str, enabled: bool = True
) -> Game:
    """Add (``enabled=True``) or remove (``enabled=False``) a co-host.

    The host may do it for any other player. A co-host may only remove
    themselves (step down).
    """
    game = _require_game(game_id)
    target = _require_player(game, target_id)
    if requester_id == game.host_id:
        if target.id == game.host_id:
            raise ValueError("The host cannot be co-host")
    elif requester_id in game.cohost_ids:
        if enabled or target.id != requester_id:
            raise ValueError("The co-host can only step down")
    else:
        raise ValueError("Only the host can set the co-host")

    if enabled and target.id not in game.cohost_ids:
        game.cohost_ids.append(target.id)
    elif not enabled and target.id in game.cohost_ids:
        game.cohost_ids.remove(target.id)
    return game


def transfer_host(
    game_id: str, requester_id: str, new_host_id: str, leave: bool = False
) -> Game:
    """Host hands over the host role to another player.

    The former host stays a normal player. With ``leave=True`` (host pressed
    "Leave") they are also removed from the game, unless the game already
    started and only 3 players would be left (then they stay, like any
    other leaver).
    """
    game = _require_game(game_id)
    if requester_id != game.host_id:
        raise ValueError("Only the host can transfer the host role")
    new_host = _require_player(game, new_host_id)
    if new_host.id == requester_id:
        raise ValueError("Choose another player as the new host")

    old_host = _require_player(game, requester_id)
    game.host_id = new_host.id
    if new_host.id in game.cohost_ids:
        game.cohost_ids.remove(new_host.id)
    game.previous_host_id = None
    game.host_check_deadline = None

    started = game.phase not in (GamePhase.LOBBY, GamePhase.NARRATOR_ORDERING)
    if leave and not (started and len(game.players) <= 3):
        _apply_player_removal(game, old_host)
    return game


def confirm_host_alive(game_id: str, player_id: str) -> Game:
    """The host explicitly answers the "are you still there?" popup."""
    game = _require_game(game_id)
    if player_id != game.host_id:
        raise ValueError("Only the host can confirm")
    touch_player(game, player_id)
    game.host_check_deadline = None
    return game


def _is_recently_seen(player: Player, now: float) -> bool:
    return now - player.last_seen <= HOST_SILENCE_S


def _pick_successor(game: Game, now: float) -> Optional[Player]:
    """First alive co-host (nomination order), else next player after the host
    in join order."""
    for cohost_id in game.cohost_ids:
        cohost = next((p for p in game.players if p.id == cohost_id), None)
        if cohost is not None and _is_recently_seen(cohost, now):
            return cohost
    ids = [p.id for p in game.players]
    if game.host_id not in ids:
        return None
    start = ids.index(game.host_id)
    for offset in range(1, len(game.players)):
        candidate = game.players[(start + offset) % len(game.players)]
        if _is_recently_seen(candidate, now):
            return candidate
    return None


def check_host_liveness(game: Game, now: float) -> Optional[str]:
    """Advance the host failover state machine for one game.

    Returns the WS event to broadcast (``"host_check"`` when the confirmation
    popup should appear, ``"host_changed"`` after a failover) or ``None``.
    """
    if game.host_id is None or len(game.players) < 2:
        return None
    host = next((p for p in game.players if p.id == game.host_id), None)
    if host is None:
        return None

    if game.host_check_deadline is None:
        if now - host.last_seen > HOST_SILENCE_S:
            game.host_check_deadline = now + HOST_CONFIRM_S
            return "host_check"
        return None

    if now < game.host_check_deadline:
        return None
    successor = _pick_successor(game, now)
    if successor is None:
        return None
    game.previous_host_id = host.id
    game.host_id = successor.id
    if successor.id in game.cohost_ids:
        game.cohost_ids.remove(successor.id)
    game.host_check_deadline = None
    return "host_changed"


def restore_previous_host(game: Game, player_id: str) -> bool:
    """If the replaced host is back, give the role back (replacement -> co-host).

    Returns True when the roles were swapped.
    """
    if game.previous_host_id is None or game.previous_host_id != player_id:
        return False
    if not any(p.id == player_id for p in game.players):
        game.previous_host_id = None
        return False
    replacement = game.host_id
    game.host_id = player_id
    if player_id in game.cohost_ids:
        game.cohost_ids.remove(player_id)
    if replacement is not None and replacement not in game.cohost_ids:
        game.cohost_ids.append(replacement)
    game.previous_host_id = None
    game.host_check_deadline = None
    return True


# ---------------------------------------------------------------------------
# Reconnect / liveness
# ---------------------------------------------------------------------------


def active_players(game: Game) -> list[Player]:
    """Players that are currently considered live (heartbeat fresh)."""
    return [p for p in game.players if p.connected]


def touch_player(game: Game, player_id: str) -> Player:
    """Mark a player as alive: connected=True and last_seen=now.

    Raises ``ValueError`` if the player is not in the game. Idempotent.
    """
    player = _require_player(game, player_id)
    player.connected = True
    player.last_seen = time.time()
    return player


def reconnect_player(game_id: str, player_id: str, recovery_token: str) -> tuple[Game, Player]:
    """Validate a recovery_token and bring a player back online.

    Returns the game + player on success. Raises ``ValueError`` with detail
    ``"recovery_failed"`` for any mismatch (unknown game, unknown player,
    wrong token) so the WS layer can answer with a single uniform error.
    """
    game = store.get_game(game_id)
    if game is None:
        raise ValueError("recovery_failed")
    player = next((p for p in game.players if p.id == player_id), None)
    if player is None or player.recovery_token != recovery_token:
        raise ValueError("recovery_failed")
    player.connected = True
    player.last_seen = time.time()
    return game, player


# ---------------------------------------------------------------------------
# Rejoin link (host-generated, single-use)
# ---------------------------------------------------------------------------
# Lets the host (or a co-host) hand a QR code to a person who lost their
# session (new phone, cleared browser, ...) so they can come back as an
# existing player. The code is kept only in memory (never in the Game model,
# so it can never leak through a broadcast), is valid for REJOIN_TTL_S seconds
# and can be claimed once. Claiming rotates the player's recovery_token, which
# locks out the previous device.

REJOIN_TTL_S = 300

# code -> (game_id, player_id, expires_at)
_rejoin_codes: dict[str, tuple[str, str, float]] = {}


def _purge_expired_rejoin_codes() -> None:
    now = time.time()
    for code in [c for c, (_g, _p, exp) in _rejoin_codes.items() if exp <= now]:
        _rejoin_codes.pop(code, None)


def create_rejoin_code(game_id: str, requester_id: str, target_id: str) -> str:
    """Host/co-host only: issue a single-use rejoin code for ``target_id``.

    Any previous code for the same player is invalidated. The host's own seat
    cannot be targeted, and nobody can generate a code for themselves.
    """
    game = _require_game(game_id)
    if not _is_host_or_cohost(game, requester_id):
        raise ValueError("Only the host or co-host can generate a rejoin link")
    target = _require_player(game, target_id)
    if target.id == game.host_id:
        raise ValueError("The host cannot be rejoined from a link")
    if target.id == requester_id:
        raise ValueError("You cannot generate a rejoin link for yourself")

    _purge_expired_rejoin_codes()
    for code in [c for c, (g, p, _e) in _rejoin_codes.items() if g == game_id and p == target_id]:
        _rejoin_codes.pop(code, None)

    code = uuid.uuid4().hex
    _rejoin_codes[code] = (game_id, target_id, time.time() + REJOIN_TTL_S)
    return code


def claim_rejoin_code(code: str) -> tuple[Game, Player]:
    """Redeem a rejoin code: returns the game and the player to act as.

    The code is consumed even on partial failure paths below (single use).
    The player's ``recovery_token`` is rotated, so the device that held the
    old token can no longer reconnect as this player.
    """
    entry = _rejoin_codes.pop(code, None)
    if entry is None or entry[2] <= time.time():
        raise ValueError("Rejoin link invalid or expired")
    game_id, player_id, _expires = entry
    game = store.get_game(game_id)
    player = None if game is None else next((p for p in game.players if p.id == player_id), None)
    if game is None or player is None:
        raise ValueError("Rejoin link invalid or expired")

    player.recovery_token = uuid.uuid4().hex
    player.connected = True
    player.last_seen = time.time()
    return game, player


def generate_rejoin_qr(code: str, base_url: str) -> tuple[str, str]:
    """Return ``(url, qr_data_uri)`` for ``{base_url}/rejoin/{code}``."""
    url = f"{base_url.rstrip('/')}/rejoin/{code}"
    img = qrcode.make(url)
    buffer = io.BytesIO()
    img.save(buffer, format="PNG")
    encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
    return url, f"data:image/png;base64,{encoded}"
