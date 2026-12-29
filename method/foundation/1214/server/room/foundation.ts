// Host-owned multiplayer room foundation. The host replaces server/room/ on
// every task: do not edit it. Games extend RoomState and pass rules to createGameRoom.
//
// It owns what every game shares: seats, names, readiness or automatic starts,
// round start/end/restart, the round timer (from the server clock), turn order,
// departures and rejections.
import { Room, ClientState, type Client, type DefineInputOptions, type StepContext } from '@colyseus/core';
import { Schema, MapSchema, type } from '@colyseus/schema';
import { createRoomDock, DOCK_SANDBOX_OPTION, DOCK_SANDBOX_MESSAGE, DOCK_CONTEXT_OPTION, type GameServices, type DockServer } from './dock.js';
export { dockServer, type GameServices, type DockReceipt, type DockServer } from './dock.js';

export class PlayerSlot extends Schema {
  @type('uint8') seat = 0;
  @type('string') name = '';
  @type('boolean') ready = false;
  /** Game-owned score; the foundation only resets it each round. */
  @type('int32') score = 0;
}

/** Base state every game extends with its own `@type` fields. */
export class RoomState extends Schema {
  /** lobby: waiting for players (or for readiness) · playing · ended: results shown */
  @type('string') phase = 'lobby';
  @type('uint16') round = 0;
  /** Milliseconds left in a timed round; 0 when untimed or not playing. */
  @type('uint32') timeLeftMs = 0;
  /** Winning sessionId, 'draw', or '' while undecided. */
  @type('string') winner = '';
  /** sessionId allowed to act in turn-based games; '' when everyone acts at once. */
  @type('string') turn = '';
  @type('uint8') minPlayers = 2;
  @type('uint8') maxPlayers = 2;
  /** True when rounds start and restart by themselves (rules.start === 'auto'). */
  @type('boolean') autoStart = false;
  @type({ map: PlayerSlot }) players = new MapSchema<PlayerSlot>();
}

/** What a round's end looks like: a winner's sessionId, 'draw', or undefined to continue. */
export type RoundResult = string | 'draw' | undefined;
/** Reject an input with a reason the player sees (plus optional stable localization code/params), or keep the turn for another move. */
export type RejectParams = Readonly<Record<string, string | number>>;
export type InputResult = void | { reject: string; code?: string; params?: RejectParams } | { keepTurn: true };

/** A seated or departed player; `uid` is set only for logged-in players (never from join options). */
export type RoomPlayer = { sessionId: string; uid?: string; name: string };
/** Player scope for a validated discrete action. The native movement step never receives this. */
export type RoomActionContext = Readonly<{ player: Readonly<RoomPlayer>; dock: DockServer }>;

/** Native input and fixed-step simulation. The foundation consumes one command
 * per seated player per step, even outside play, so stale input never piles up.
 * Commands are borrowed for this step only; do not retain the map or its values. */
export interface RealtimeRules<S extends RoomState, M extends Schema> {
  input: new () => M;
  tickRate: number;
  subSteps?: number;
  options?(state: S): Omit<DefineInputOptions<M>, 'tickRate' | 'stepMs' | 'stepSeconds' | 'subSteps'>;
  step(state: S, commands: ReadonlyMap<string, M | undefined>, ctx: StepContext): void;
}

export interface GameRules<S extends RoomState, I, M extends Schema = Schema> {
  minPlayers: number;
  maxPlayers: number;
  /** Timed rounds end when the clock runs out; omit for untimed games. */
  roundSeconds?: number;
  /** Legacy variable-interval tick in milliseconds. New movement uses realtime. */
  tickMs?: number;
  /** Native movement path; mutually exclusive with tickMs. */
  realtime?: RealtimeRules<S, M>;
  /** State broadcast interval, independent of simulation rate. Default: 50 ms. */
  patchRateMs?: number;
  /** Only `state.turn` may act; the turn passes to the next seat after each accepted input. */
  turnBased?: boolean;
  /**
   * How rounds begin. 'ready' (default): when every seated player is ready.
   * 'auto': as soon as `minPlayers` are seated, and again shortly after each round ends,
   * so players go straight into play; players can also join a running round.
   */
  start?: 'ready' | 'auto';
  createState(): S;
  /** Reset the game's own fields for a new round. Players are in seat order. */
  setupRound(state: S, players: string[]): void;
  /** Validate the shape of a client message before it reaches applyInput. */
  isInput(raw: unknown): raw is I;
  /** Apply one validated player input. Validate fully before mutating state. */
  applyInput(state: S, playerId: string, input: I, context?: RoomActionContext): InputResult;
  /** Give a player who joins a running round their game objects ('auto' start).
   * Without it they wait for the next round. */
  addPlayer?(state: S, playerId: string): void;
  /** Remove a departed player's game objects (the foundation removes their seat). */
  removePlayer?(state: S, playerId: string): void;
  /**
   * Seconds a player whose connection dropped (screen lock, app switch, network
   * change) keeps their seat, score and game objects while their client reconnects.
   * They count as seated meanwhile; removePlayer runs only if they do not return.
   * Default 20; 0 removes them at once.
   */
  reconnectSeconds?: number;
  /** Advance real-time games by one tick. */
  tick?(state: S, dtMs: number): void;
  /** Decide whether the round is over; `timeUp` is true when the clock ran out. */
  result(state: S, timeUp: boolean): RoundResult;
  /** Load a player's saved data when they join, through the game's Dock routes. Runs
   * outside the game loop: check `state.players.has(player.sessionId)` before applying. */
  playerJoined?(state: S, player: RoomPlayer, dock: DockServer): void | Promise<void>;
  /** Save results after a round ends, through the game's Dock command routes. Use a
   * stable operationId per round and player (e.g. `${roomId}:${round}:${uid}`). */
  roundEnded?(state: S, round: { roomId: string; round: number; result: RoundResult; players: RoomPlayer[] }, dock: DockServer): void | Promise<void>;
}

// The host's two-player check shortens timed rounds through this variable.
const testRoundMs = Number(process.env.LOOPIT_ROOM_TEST_ROUND_MS) || 0;
/** Results stay on screen this long before an 'auto' room starts the next round. */
const AUTO_RESTART_MS = 3000;
const RECONNECT_SECONDS = 20;

export function createGameRoom<S extends RoomState, I, M extends Schema = Schema>(rules: GameRules<S, I, M>, services?: GameServices) {
  return class GameRoom extends Room<{ state: S; input: M }> {
    /** The Runner only permits sandbox matching for rooms with verified admission. */
    static readonly loopitDockSandboxProtocol = 1;
    maxClients = rules.maxPlayers;
    state = rules.createState();
    /** Everyone who joined this round, kept after they leave so results can still be saved. */
    private roster = new Map<string, RoomPlayer>();
    private roomDock = createRoomDock(services, Date.now, () => this.dockContext !== 'live');
    private dockContext = 'live';
    private createDockContext?: unknown;
    private dockProjectId?: string;
    private roundStartedAt = 0;
    private auto = rules.start === 'auto';
    private restart?: { clear(): void };
    private profileNameSynced = new Set<string>();

    constructor() {
      super();
      // Legacy subclasses may call super.onCreate() without forwarding options.
      // Capture only the host context before that override runs, never its grant.
      const create = this.onCreate;
      this.onCreate = (options?: Record<string, unknown>) => {
        this.createDockContext = options?.[DOCK_CONTEXT_OPTION];
        return create.call(this, options);
      };
    }

    onCreate(options?: Record<string, unknown>) {
      const context = this.createDockContext ?? options?.[DOCK_CONTEXT_OPTION] ?? 'live';
      if (context !== 'live' && (typeof context !== 'string' || !/^s:[A-Za-z0-9_-]{1,128}$/.test(context)))
        throw new Error('Invalid Dock sandbox room context');
      this.dockContext = context;
      if (rules.reconnectSeconds !== undefined && !(Number.isFinite(rules.reconnectSeconds) && rules.reconnectSeconds >= 0))
        throw new Error('Invalid reconnectSeconds');
      this.state.minPlayers = rules.minPlayers;
      this.state.maxPlayers = rules.maxPlayers;
      this.state.autoStart = this.auto;
      this.setPatchRate(rules.patchRateMs ?? 50);
      this.onMessage('ready', (client, raw: unknown) => this.setReady(client, raw !== false));
      this.onMessage('input', (client, raw: unknown) => this.input(client, raw));
      this.onMessage('__loopit_profile_name', (client, raw: unknown) => this.updatePlayerName(client, raw));
      this.onMessage(DOCK_SANDBOX_MESSAGE, async (client, raw: unknown) => {
        try {
          const reply = await this.roomDock.refresh(client.sessionId, this.verifiedUid(client), raw);
          if (this.state.players.has(client.sessionId)) this.advertiseCapabilities(client);
          return reply;
        } catch (error) {
          if (error && typeof error === 'object' && 'retryable' in error && error.retryable === true)
            return { protocol: 1, retryable: true };
          throw new Error('Dock sandbox session is unavailable; rejoin the game');
        }
      });
      const realtime = rules.realtime;
      if (realtime) {
        if (rules.tickMs !== undefined) throw new Error('Choose realtime or tickMs, not both');
        if (!Number.isFinite(realtime.tickRate) || realtime.tickRate <= 0) throw new Error('Invalid realtime.tickRate');
        this.inputs = this.defineInput(realtime.input, realtime.options?.(this.state));
        const commands = new Map<string, M | undefined>();
        this.setFixedTimestep(ctx => {
          commands.clear();
          for (const id of this.state.players.keys()) commands.set(id, this.inputs!.get(id).next());
          if (this.state.phase !== 'playing') return;
          realtime.step(this.state, commands, ctx);
          this.step(ctx.dtMs);
        }, realtime.tickRate, { subSteps: realtime.subSteps ?? 1 });
      } else this.setSimulationInterval(dtMs => this.step(dtMs), rules.tickMs ?? 250);
    }

    async onJoin(client: Client, options?: { name?: unknown; [DOCK_SANDBOX_OPTION]?: unknown; [DOCK_CONTEXT_OPTION]?: unknown }) {
      const uid = this.verifiedUid(client);
      // Verify before adding the player or running any game hook. Never copy the
      // credential into the schema, roster, metadata, or game-owned options.
      const supplied = Boolean(options && Object.hasOwn(options, DOCK_SANDBOX_OPTION));
      const sandbox = options?.[DOCK_SANDBOX_OPTION];
      if (options) delete options[DOCK_SANDBOX_OPTION];
      const hint = options?.[DOCK_CONTEXT_OPTION] ?? 'live';
      if (options) delete options[DOCK_CONTEXT_OPTION];
      const entry: RoomPlayer = { sessionId: client.sessionId, name: '', ...(uid ? { uid } : {}) };
      try {
        const auth = client.auth as { previewOnly?: unknown; previewRole?: unknown } | undefined;
        if (auth?.previewRole === 'reviewer' && !supplied) throw new Error('Preview player requires a sandbox');
        await this.roomDock.join(client.sessionId, uid, sandbox, supplied, auth?.previewOnly === true, context => {
          if (hint !== this.dockContext || (context ? `s:${context.contextId}` : 'live') !== this.dockContext ||
              (context && this.dockProjectId && this.dockProjectId !== context.projectId))
            throw new Error('Room storage context does not match');
          if (client.state === ClientState.LEAVING || client.state === ClientState.CLOSED)
            throw new Error('Connection closed before room admission');
          const taken = new Set<number>();
          this.state.players.forEach(player => taken.add(player.seat));
          const seat = [...Array(rules.maxPlayers).keys()].find(index => !taken.has(index)) ?? 0;
          const player = new PlayerSlot();
          player.seat = seat;
          player.name = this.resolvePlayerName(options?.name, seat, client.sessionId);
          entry.name = player.name;
          this.state.players.set(client.sessionId, player);
          this.roster.set(client.sessionId, entry);
          if (context) this.dockProjectId = context.projectId;
        });
      } catch {
        if (client.state === ClientState.LEAVING || client.state === ClientState.CLOSED)
          throw new Error('Connection closed before room admission');
        throw new Error('Dock sandbox session is unavailable; rejoin the game');
      }
      // An admitted connection can leave before the async registration returns.
      // onLeave already removed that seat; never start its game hook afterwards.
      if (!this.state.players.has(client.sessionId)) return;
      this.advertiseCapabilities(client);
      if (rules.playerJoined) {
        const dock = this.roomDock.forPlayer(client.sessionId);
        this.background('playerJoined', () => rules.playerJoined!(this.state, entry, dock));
      }
      if (this.state.players.size >= rules.maxPlayers) void this.lock();
      if (!this.auto) return;
      if (this.state.phase === 'playing') rules.addPlayer?.(this.state, client.sessionId);
      else if (this.state.phase === 'lobby' && this.state.players.size >= rules.minPlayers) this.startRound();
    }

    // An unintended disconnect keeps the seat for a while; the SDK reconnects on its
    // own with the same sessionId. If the window passes, Colyseus then calls onLeave.
    onDrop(client: Client) {
      const seconds = rules.reconnectSeconds ?? RECONNECT_SECONDS;
      if (seconds > 0) void this.allowReconnection(client, seconds).catch(() => undefined);
    }

    async onReconnect(client: Client) {
      await this.roomDock.reconnect(client.sessionId);
      if (this.state.players.has(client.sessionId)) this.advertiseCapabilities(client);
    }
    onDispose() { this.roomDock.clear(); }

    private verifiedUid(client: Client): string | undefined {
      const auth = client.auth as { kind?: unknown; uid?: unknown } | undefined;
      return auth?.kind === 'user' && typeof auth.uid === 'string' && auth.uid ? auth.uid : undefined;
    }

    /** Advertise optional Room Kit handlers using an internal `__` message silently ignored by older clients. */
    private advertiseCapabilities(client: Client) {
      if (typeof client.send !== 'function') return;
      const sendCaps = () => {
        if (!this.state.players.has(client.sessionId)) return;
        if (client.state === ClientState.LEAVING || client.state === ClientState.CLOSED) return;
        client.send('__loopit_caps', { profileName: true });
      };
      sendCaps();
      const baseMs = rules.patchRateMs ?? 50;
      this.clock?.setTimeout?.(sendCaps, Math.max(100, baseMs * 2));
      this.clock?.setTimeout?.(sendCaps, Math.max(400, baseMs * 6));
    }

    /** Convert to well-formed UTF-8 (replacing any lone UTF-16 surrogates) and slice by full code points. */
    private sliceCodePoints(text: string, max: number): string {
      const wellFormed = Buffer.from(text, 'utf8').toString('utf8');
      return Array.from(wellFormed).slice(0, Math.max(0, max)).join('');
    }

    /** Assign a trimmed <=24-code-point seat name and disambiguate duplicates against active seats. */
    private resolvePlayerName(raw: unknown, seat: number, excludeSessionId?: string): string {
      const base = typeof raw === 'string' && raw.trim() ? this.sliceCodePoints(raw.trim(), 24) : `Player ${seat + 1}`;
      const taken = new Set<string>();
      this.state.players.forEach((existing, id) => {
        if (id !== excludeSessionId && existing.name) taken.add(existing.name.toLowerCase());
      });
      if (!taken.has(base.toLowerCase())) return base;
      const format = (num: number) => {
        const suffix = ` #${num}`;
        const maxBase = Math.max(1, 24 - suffix.length);
        return `${this.sliceCodePoints(base, maxBase).trimEnd()}${suffix}`;
      };
      const preferred = format(seat + 1);
      if (!taken.has(preferred.toLowerCase())) return preferred;
      for (let n = 2; n <= rules.maxPlayers + 8; n++) {
        const candidate = format(n);
        if (!taken.has(candidate.toLowerCase())) return candidate;
      }
      return preferred;
    }

    /** Sync a late-arriving Loopit App nickname once after instant foreground/movement room entry. */
    private updatePlayerName(client: Client, raw: unknown) {
      if (typeof raw !== 'string' || !raw.trim()) return;
      if (this.profileNameSynced.has(client.sessionId)) return;
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      this.profileNameSynced.add(client.sessionId);
      const next = this.resolvePlayerName(raw, player.seat, client.sessionId);
      if (next === player.name) return;
      player.name = next;
      const entry = this.roster.get(client.sessionId);
      if (entry) entry.name = next;
    }

    onLeave(client: Client) {
      // Core also calls onLeave after a rejected onJoin. That client never
      // acquired a game seat and must not trigger game-owned departure logic.
      this.profileNameSynced.delete(client.sessionId);
      if (!this.state.players.delete(client.sessionId)) return;
      rules.removePlayer?.(this.state, client.sessionId);
      // Only round settlement needs a departed player's snapshot. A room with
      // no settlement can stay open indefinitely, so release the scope now.
      if (!rules.roundEnded) {
        this.roster.delete(client.sessionId);
        this.roomDock.remove(client.sessionId);
      }
      void this.unlock();
      if (this.state.phase === 'playing' && this.state.players.size < rules.minPlayers) {
        // Not enough players to continue: return everyone to the lobby.
        this.state.phase = 'lobby';
        this.state.timeLeftMs = 0;
        this.state.turn = '';
        this.state.players.forEach(player => { player.ready = false; });
      } else if (this.state.turn === client.sessionId) this.state.turn = this.nextTurn(client.sessionId);
    }

    // Dock calls never block or crash the room; the rule hook owns its retries.
    private background(hook: string, run: () => void | Promise<void>) {
      Promise.resolve().then(run).catch(error => console.warn(`[room] ${hook} failed`, (error as Error)?.message ?? error));
    }

    private seated(): string[] {
      const seats: Array<[number, string]> = [];
      this.state.players.forEach((player, id) => seats.push([player.seat, id]));
      return seats.sort((a, b) => a[0] - b[0]).map(([, id]) => id);
    }

    private nextTurn(after: string): string {
      const order = this.seated();
      if (!order.length) return '';
      const index = order.indexOf(after);
      return order[(index + 1) % order.length] ?? order[0];
    }

    private setReady(client: Client, ready: boolean) {
      const player = this.state.players.get(client.sessionId);
      if (!player || this.state.phase === 'playing') return;
      player.ready = ready;
      let all = this.state.players.size >= rules.minPlayers;
      this.state.players.forEach(p => { all &&= p.ready; });
      if (all) this.startRound();
    }

    private startRound() {
      this.restart?.clear();
      this.restart = undefined;
      const order = this.seated();
      for (const id of [...this.roster.keys()]) if (!this.state.players.has(id)) this.roster.delete(id);
      this.roomDock.prune(this.roster.keys());
      this.state.round += 1;
      this.state.winner = '';
      this.state.players.forEach(player => { player.ready = false; player.score = 0; });
      rules.setupRound(this.state, order);
      // Alternate who starts each round in turn-based games.
      this.state.turn = rules.turnBased ? order[(this.state.round - 1) % order.length] ?? '' : '';
      this.roundStartedAt = this.clock.currentTime;
      this.state.timeLeftMs = this.roundMs();
      this.state.phase = 'playing';
    }

    private roundMs() {
      return rules.roundSeconds ? (testRoundMs || rules.roundSeconds * 1000) : 0;
    }

    private endRound(result: RoundResult) {
      this.state.phase = 'ended';
      this.state.winner = result ?? 'draw';
      this.state.turn = '';
      this.state.timeLeftMs = 0;
      if (rules.roundEnded) {
        const round = { roomId: this.roomId, round: this.state.round, result: this.state.winner, players: [...this.roster.values()] };
        const dock = this.roomDock.snapshot(this.roster.keys());
        this.background('roundEnded', () => rules.roundEnded!(this.state, round, dock));
      }
      if (!this.auto) return;
      this.restart = this.clock.setTimeout(() => {
        this.restart = undefined;
        if (this.state.phase !== 'ended') return;
        if (this.state.players.size >= rules.minPlayers) this.startRound();
        else this.state.phase = 'lobby';
      }, AUTO_RESTART_MS);
    }

    private input(client: Client, raw: unknown) {
      // Real-time clients keep sending until they see the round end: drop late or
      // early inputs silently instead of showing players an error.
      if (this.state.phase !== 'playing' || !this.state.players.has(client.sessionId)) return;
      if (rules.turnBased && this.state.turn !== client.sessionId) return client.send('rejected', { reason: 'It is not your turn', code: 'not_your_turn' });
      if (!rules.isInput(raw)) return client.send('rejected', { reason: 'Invalid input', code: 'invalid_input' });
      const player = this.roster.get(client.sessionId);
      if (!player) return;
      const outcome = rules.applyInput(this.state, client.sessionId, raw, {
        player, dock: this.roomDock.forPlayer(client.sessionId),
      });
      if (outcome && 'reject' in outcome) {
        return client.send('rejected', {
          reason: outcome.reject,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.params ? { params: outcome.params } : {}),
        });
      }
      const result = rules.result(this.state, false);
      if (result !== undefined) return this.endRound(result);
      if (rules.turnBased && !(outcome && 'keepTurn' in outcome)) this.state.turn = this.nextTurn(client.sessionId);
    }

    private step(dtMs: number) {
      if (this.state.phase !== 'playing') return;
      rules.tick?.(this.state, dtMs);
      const total = this.roundMs();
      if (total) this.state.timeLeftMs = Math.max(0, Math.round(total - (this.clock.currentTime - this.roundStartedAt)));
      const result = rules.result(this.state, total > 0 && this.state.timeLeftMs === 0);
      if (result !== undefined) this.endRound(result);
      else if (total > 0 && this.state.timeLeftMs === 0) this.endRound('draw');
    }
  };
}
