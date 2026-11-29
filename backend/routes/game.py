"""REST endpoints (``.docs/API_SPECS.md``). All mutations flow through
:mod:`backend.services.game_service`; broadcasts use :mod:`backend.routes.websocket`.
"""

from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from backend.models.constants import MAX_CARD_NUMBER, MIN_CARD_NUMBER
from backend.models.game import Game
from backend.models.game_phase import GamePhase
from backend.routes import websocket as ws_routes
from backend.services import game_service

router = APIRouter()

# ---------------------------------------------------------------------------
# Shared field types (single source of truth for request validation)
# ---------------------------------------------------------------------------

_ID_PATTERN = r"^[A-Fa-f0-9]{1,32}$"

GameIdField = Annotated[str, Field(min_length=1, max_length=32, pattern=_ID_PATTERN)]
PlayerIdField = Annotated[str, Field(min_length=1, max_length=32, pattern=_ID_PATTERN)]
NicknameField = Annotated[str, Field(min_length=1, max_length=16)]
CardNumberField = Annotated[int, Field(ge=MIN_CARD_NUMBER, le=MAX_CARD_NUMBER)]


class _Body(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")


class JoinGameRequest(_Body):
    game_id: GameIdField
    nickname: NicknameField


class CreateGameRequest(_Body):
    nickname: NicknameField
    ruleset: str = Field(default="standard", min_length=1, max_length=32)
    votes_per_player: int = Field(default=1, ge=1, le=2)


class StartGameRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField


class NextPhaseRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField


class ManagePlayerRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField  # the requester (must be the host)
    target_id: PlayerIdField


class SetCohostRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField
    target_id: PlayerIdField
    enabled: bool = True  # true = make co-host, false = remove co-host role


class TransferHostRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField
    target_id: PlayerIdField
    leave: bool = False  # host pressed "Leave": also remove them from the game


class ClaimRejoinRequest(_Body):
    code: Annotated[str, Field(min_length=1, max_length=64, pattern=_ID_PATTERN)]


class HostAliveRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField


class SubmitCardRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField
    card_number: CardNumberField


class SubmitVoteRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField
    card_number: CardNumberField


class UpdateVoteRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField
    card_numbers: list[CardNumberField] = Field(min_length=1, max_length=2)


class SetNarratorQueueRequest(_Body):
    game_id: GameIdField
    player_id: PlayerIdField
    narrator_ids: list[PlayerIdField] = Field(min_length=1)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_SCORE_LIKE_PHASES = frozenset(
    {GamePhase.SCORING, GamePhase.LEADERBOARD}
)


def _game_json(game: Game) -> dict[str, Any]:
    # Same sanitized projection used by every WebSocket broadcast.
    return ws_routes.game_wire(game)


def _http_from_value_error(exc: ValueError) -> HTTPException:
    msg = str(exc)
    status = 404 if msg == "Game not found" else 400
    return HTTPException(status_code=status, detail=msg)


def _next_phase_event(game: Game) -> str:
    return "scores_updated" if game.phase in _SCORE_LIKE_PHASES else "phase_changed"


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@router.get("/rulesets")
def list_rulesets() -> list[dict[str, str]]:
    from backend.rules.rules_loader import available_rulesets  # noqa: PLC0415

    return [{"name": name} for name in available_rulesets()]


@router.post("/create_game")
def create_game(body: CreateGameRequest, request: Request) -> dict[str, Any]:
    try:
        game, player = game_service.create_game_with_host(
            nickname=body.nickname,
            ruleset=body.ruleset,
            votes_per_player=body.votes_per_player,
            base_url=str(request.base_url),
        )
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    return {
        "game_id": game.id,
        "player_id": player.id,
        "recovery_token": player.recovery_token,
        "qr_code": game.qr_code,
    }


@router.post("/join_game")
async def join_game(body: JoinGameRequest) -> dict[str, Any]:
    try:
        game, player = game_service.join_game(body.game_id, body.nickname)
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "player_joined")
    # recovery_token is returned ONLY here, to the joining client. Every other
    # response and every broadcast strips it (see _game_json / _game_wire).
    return {
        "player_id": player.id,
        "game_id": game.id,
        "recovery_token": player.recovery_token,
        "game": _game_json(game),
    }


@router.post("/create_rejoin_link")
def create_rejoin_link(body: ManagePlayerRequest, request: Request) -> dict[str, Any]:
    """Host/co-host: single-use QR/link letting someone re-enter as ``target_id``."""
    try:
        code = game_service.create_rejoin_code(body.game_id, body.player_id, body.target_id)
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    url, qr = game_service.generate_rejoin_qr(code, str(request.base_url))
    return {
        "rejoin_url": url,
        "qr_code": qr,
        "expires_in": game_service.REJOIN_TTL_S,
    }


@router.post("/claim_rejoin")
async def claim_rejoin(body: ClaimRejoinRequest) -> dict[str, Any]:
    try:
        game, player = game_service.claim_rejoin_code(body.code)
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "player_reconnected")
    # Like /join_game, the (rotated) recovery_token is returned only here.
    return {
        "player_id": player.id,
        "game_id": game.id,
        "recovery_token": player.recovery_token,
        "game": _game_json(game),
    }


@router.post("/start_game")
async def start_game(body: StartGameRequest) -> dict[str, Any]:
    try:
        game = game_service.start_game(body.game_id, body.player_id)
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "phase_changed")
    return {"game": _game_json(game)}


@router.post("/next_phase")
async def next_phase(body: NextPhaseRequest) -> dict[str, Any]:
    try:
        game = game_service.next_phase(body.game_id, body.player_id)
    except game_service.DuplicateCardError as exc:
        await ws_routes.notify_game_error(exc.game, exc.error, str(exc))
        return {"game": _game_json(exc.game)}
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, _next_phase_event(game))
    return {"game": _game_json(game)}


@router.post("/set_narrator_queue")
async def set_narrator_queue(body: SetNarratorQueueRequest) -> dict[str, Any]:
    try:
        game = game_service.set_narrator_queue(
            body.game_id, body.player_id, body.narrator_ids
        )
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "phase_changed")
    return {"game": _game_json(game)}


@router.post("/skip_player")
async def skip_player(body: ManagePlayerRequest) -> dict[str, Any]:
    try:
        game = game_service.skip_player(body.game_id, body.player_id, body.target_id)
    except game_service.DuplicateCardError as exc:
        await ws_routes.notify_game_error(exc.game, exc.error, str(exc))
        return {"game": _game_json(exc.game)}
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "player_skipped")
    return {"game": _game_json(game)}


@router.post("/remove_player")
async def remove_player(body: ManagePlayerRequest) -> dict[str, Any]:
    try:
        game = game_service.remove_player(body.game_id, body.player_id, body.target_id)
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "player_removed")
    return {"game": _game_json(game)}


@router.post("/set_cohost")
async def set_cohost(body: SetCohostRequest) -> dict[str, Any]:
    try:
        game = game_service.set_cohost(
            body.game_id, body.player_id, body.target_id, enabled=body.enabled
        )
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "cohost_changed")
    return {"game": _game_json(game)}


@router.post("/transfer_host")
async def transfer_host(body: TransferHostRequest) -> dict[str, Any]:
    try:
        game = game_service.transfer_host(
            body.game_id, body.player_id, body.target_id, leave=body.leave
        )
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "host_changed")
    return {"game": _game_json(game)}


@router.post("/host_alive")
async def host_alive(body: HostAliveRequest) -> dict[str, Any]:
    try:
        game = game_service.confirm_host_alive(body.game_id, body.player_id)
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "game_state")
    return {"game": _game_json(game)}


@router.post("/select_narrator")
async def select_narrator(body: NextPhaseRequest) -> dict[str, Any]:
    """Deprecated no-op kept for backward compatibility."""
    game = game_service.get_game(body.game_id)
    if game is None:
        raise HTTPException(status_code=404, detail="Game not found")
    return {"game": _game_json(game)}


@router.post("/confirm_narrator")
async def confirm_narrator(body: NextPhaseRequest) -> dict[str, Any]:
    """Deprecated no-op kept for backward compatibility."""
    game = game_service.get_game(body.game_id)
    if game is None:
        raise HTTPException(status_code=404, detail="Game not found")
    return {"game": _game_json(game)}


@router.post("/submit_card")
async def submit_card(body: SubmitCardRequest) -> dict[str, Any]:
    try:
        game = game_service.submit_card(body.game_id, body.player_id, body.card_number)
    except game_service.DuplicateCardError as exc:
        await ws_routes.notify_game_error(exc.game, exc.error, str(exc))
        return {"game": _game_json(exc.game)}
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "card_submitted")
    return {"game": _game_json(game)}


@router.post("/submit_vote")
async def submit_vote(body: SubmitVoteRequest) -> dict[str, Any]:
    try:
        game = game_service.submit_vote(body.game_id, body.player_id, body.card_number)
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "vote_submitted")
    return {"game": _game_json(game)}


@router.post("/update_vote")
async def update_vote(body: UpdateVoteRequest) -> dict[str, Any]:
    try:
        game = game_service.update_vote(
            body.game_id, body.player_id, body.card_numbers
        )
    except ValueError as exc:
        raise _http_from_value_error(exc) from exc
    await ws_routes.notify_game_room(game, "vote_submitted")
    return {"game": _game_json(game)}


