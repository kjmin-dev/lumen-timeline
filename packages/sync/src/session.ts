import { createEditor } from "@lumen-timeline/core";
import type {
  CommitHistory,
  EditCommand,
  EditCommit,
  EditResult,
  Editor,
  GateDecision,
  GatedTransaction,
  ProjectSnapshot,
} from "@lumen-timeline/core";
import { canonical, isMessage, sameJson } from "./util.ts";
import { computeTextChanges, pluginTextFields } from "./text-changes.ts";
import type {
  AcceptedMessage,
  JoinedMessage,
  RejectedMessage,
  SessionOptions,
  SessionStatus,
  SnapshotMessage,
  SyncClock,
  SyncMessage,
  SyncReport,
  SyncSession,
} from "./types.ts";

/** A local transaction the sequencer has not answered. */
interface Pending {
  /** Assigned when it is first sent. */
  n: number | null;
  readonly commands: readonly EditCommand[];
  /** How the user made it: a recorded or ignored edit, an undo or a redo. */
  readonly history: CommitHistory;
  /** The visible commit that applied it, or `null` while it is held. */
  commit: EditCommit | null;
  readonly held: boolean;
  sentAt: number | null;
}

function defaultClock(): SyncClock {
  const set: unknown = Reflect.get(globalThis, "setTimeout");
  const clear: unknown = Reflect.get(globalThis, "clearTimeout");
  return {
    now: () => Date.now(),
    setTimeout(callback, ms) {
      if (typeof set !== "function") return undefined;
      const handle: unknown = Reflect.apply(set, globalThis, [callback, ms]);
      return handle;
    },
    clearTimeout(handle) {
      if (typeof clear === "function") Reflect.apply(clear, globalThis, [handle]);
    },
  };
}

/** Whether two snapshots hold the same document. Their revisions may differ. */
function sameDocument(a: ProjectSnapshot, b: ProjectSnapshot): boolean {
  const { revision: _a, ...left } = a;
  const { revision: _b, ...right } = b;
  return sameJson(left, right);
}

/**
 * Keeps an editor in step with a sequencer. The session holds two documents:
 * the confirmed one, which only the sequencer's messages change, and the
 * visible editor, which also shows this session's pending transactions. After
 * another participant's entry, it replaces the visible document with the
 * confirmed one and replays what is pending on top.
 */
export function connectSession({
  id,
  transport: first,
  policy = "queue",
  deadline = 30000,
  retry = 1000,
  poll = 5000,
  retain = 1000,
  history,
  clock = defaultClock(),
  plugins,
}: SessionOptions): SyncSession {
  let transport = first;
  let status: SessionStatus = "connecting";
  let actor: string | null = null;
  let visible: Editor | null = null;
  let confirmed: Editor | null = null;
  let offVisible: () => unknown = () => {};
  const pending: Pending[] = [];
  // Sent, then rolled back or discarded before an answer: the sequencer may have applied them.
  // What they did to history stands until that is known.
  let abandoned: Pending[] = [];
  // The last sequence number assigned.
  let next = 0;
  const actors = new Map<string, number>();
  const log: AcceptedMessage[] = [];
  // Names the entry that made the confirmed revision, if its sequencer names entries.
  let last: string | undefined;
  // The next transaction the visible editor's gate sees is the session's own. A subscriber may edit
  // in answer to it, and that edit is the user's, so each own transaction is told by its commands.
  let own = false;
  const mine = new WeakSet<readonly EditCommand[]>();
  // Set while the visible document is being rebuilt. What the user adds meanwhile is sent after it.
  let rebuilding = false;
  // An edit made during a rebuild may lie under pending ones that the sequencer applies before it.
  let disordered = false;
  // Ask for a snapshot rather than the entries after this revision.
  let refresh = false;
  // Set when entries went missing, until a `joined` answer says none are.
  let behind = false;
  // When the last hello was sent: a missing entry asks again at most once per retry.
  let helloAt = -Infinity;
  // A `joined` answer that came before the entries it follows, which complete it.
  let awaiting: JoinedMessage | null = null;
  let disposed = false;
  let retryTimer: unknown = null;
  // A retry waits for answers; a poll checks for entries an idle session missed.
  let timerKind: "retry" | "poll" | null = null;
  let deadlineTimer: unknown = null;
  const listeners = new Set<(report: SyncReport) => void>();
  const textFields = pluginTextFields(plugins);
  const { promise: ready, resolve, reject: fail } = Promise.withResolvers<Editor>();
  // A session disposed before it is ready rejects `ready`, which a host may not await.
  ready.catch(() => {});

  function report(message: SyncReport): void {
    // oxlint-disable-next-line unicorn/no-useless-spread -- Listeners may unsubscribe during delivery.
    for (const listener of [...listeners]) listener(message);
  }
  function setStatus(next: SessionStatus): void {
    if (status === next) return;
    status = next;
    report({ type: "status", status });
  }
  // Every number up to here is answered or abandoned, so it is never sent again.
  function floor(): number {
    let lowest = Infinity;
    for (const item of pending) if (item.n !== null && item.n < lowest) lowest = item.n;
    return lowest === Infinity ? next : lowest - 1;
  }
  function hello(): void {
    helloAt = clock.now();
    transport.send({
      type: "hello",
      project: id,
      revision: refresh ? null : (confirmed?.getSnapshot().revision ?? null),
      ...(actor === null ? {} : { actor }),
      n: floor(),
    });
    arm();
  }
  // Entries went missing. The sequencer answers a hello with every entry after
  // the confirmed revision, so one hello per retry is enough: over a link that
  // reorders, asking on every gap brought the same entries back out of order,
  // each of them another gap, and the hellos multiplied. The retry timer asks
  // again until a `joined` answer finds nothing missing.
  function rejoin(): void {
    behind = true;
    if (clock.now() - helloAt >= retry) hello();
    else arm();
  }
  function submit(item: Pending): void {
    if (actor === null) return;
    if (item.n === null) item.n = ++next;
    item.sentAt = clock.now();
    transport.send({ type: "submit", actor, n: item.n, commands: item.commands });
    arm();
  }
  function enqueue(item: Pending): void {
    pending.push(item);
    if (rebuilding) {
      disordered = true;
      return;
    }
    if (status === "connected") submit(item);
    report({ type: "pending", count: pending.length });
  }
  function remove(item: Pending): void {
    const index = pending.indexOf(item);
    if (index >= 0) pending.splice(index, 1);
  }

  function stopTimer(): void {
    if (retryTimer !== null) clock.clearTimeout(retryTimer);
    retryTimer = null;
    timerKind = null;
  }
  // One timer serves rejoining, polling and the confirmation deadline.
  function arm(): void {
    if (disposed || status === "disconnected") return;
    const kind =
      status === "connecting" || behind || pending.some((item) => item.sentAt !== null)
        ? "retry"
        : poll > 0
          ? "poll"
          : null;
    if (kind === timerKind || (kind === null && retryTimer === null)) return;
    // A retry replaces a slower poll; a poll waits for a retry already set.
    if (kind === "poll" && timerKind === "retry") return;
    stopTimer();
    if (kind === null) return;
    timerKind = kind;
    retryTimer = clock.setTimeout(tick, kind === "retry" ? retry : poll);
  }
  function tick(): void {
    retryTimer = null;
    timerKind = null;
    if (disposed || status === "disconnected") return;
    const now = clock.now();
    if (policy === "confirmed") {
      const late = pending.filter(
        (item) => item.held && item.sentAt !== null && now - item.sentAt >= deadline,
      );
      if (late.length) discard(late);
    }
    const sent = pending.filter((item) => item.sentAt !== null);
    // Rejoin when connecting, when entries went missing, when an answer is
    // overdue, or when an idle poll is due.
    if (
      status === "connecting" ||
      behind ||
      !sent.length ||
      sent.some((item) => item.sentAt !== null && now - item.sentAt >= retry)
    )
      hello();
    else arm();
  }

  // The sequencer did not apply these, or will not see them: no undo or redo is of them, and what
  // they undid or redid is back where it was.
  function forget(items: readonly Pending[]): void {
    for (const item of items) if (item.commit) visible?.history.forget(item.commit);
  }

  // Replays pending transactions over the confirmed document. Each takes over
  // its history entry. One that no longer applies is left out of the visible
  // document. If it was sent, the sequencer still decides it, so it waits for
  // the answer; if not, it is dropped and reported.
  function rebuild(
    remoteCommit: EditCommit | null = null,
    pendingCommits: readonly EditCommit[] = [],
    priorVisible?: ProjectSnapshot,
    priorApplied: readonly EditCommit[] = [],
  ): void {
    if (!visible || !confirmed) return;
    const view = visible;
    const beforeVisible = priorVisible ?? view.getSnapshot();
    const appliedCommits: EditCommit[] = [...priorApplied];
    const dropped: SyncReport[] = [];
    // Not what a subscriber adds while these replay: the visible document already shows that.
    const replays = pending.filter((item) => !item.held);
    disordered = false;
    rebuilding = true;
    try {
      const replaced = view.replace(confirmed.getSnapshot());
      if (replaced.ok && !replaced.unchanged) appliedCommits.push(replaced);
      for (const item of replays) {
        const result = apart(() =>
          view.dispatch(
            item.commands,
            item.commit ? { rebases: item.commit } : { history: "ignore" },
          ),
        );
        if (!result.ok) {
          if (item.n !== null) continue;
          remove(item);
          forget([item]);
          dropped.push({
            type: "dropped",
            code: result.code,
            reason: result.reason,
            commands: item.commands,
          });
        } else if (!result.unchanged) {
          item.commit = result;
          appliedCommits.push(result);
        }
      }
    } finally {
      rebuilding = false;
    }
    const changes = computeTextChanges({
      beforeVisible,
      afterVisible: view.getSnapshot(),
      remoteCommit,
      pendingCommits,
      appliedCommits,
      pluginFields: textFields,
    });
    if (status === "connected") for (const item of pending) if (item.n === null) submit(item);
    if (changes.length) report({ type: "text", changes });
    for (const message of dropped) report(message);
    report({ type: "pending", count: pending.length });
  }
  /** Runs an edit of the visible editor that is the session's own, not the user's. */
  function apart(edit: () => EditResult): EditResult {
    own = true;
    try {
      return edit();
    } finally {
      own = false;
    }
  }

  // Answers for numbers up to `n` that never arrived: the confirmed document
  // shows what happened to them. With `complete`, every entry up to it came one
  // by one, so what is still pending was not accepted. A snapshot does not say.
  function settle(n: number, complete: boolean): boolean {
    let changed = false;
    for (const item of pending.slice()) {
      if (item.n === null || item.n > n) continue;
      remove(item);
      if (complete) forget([item]);
      changed ||= !item.held;
      report({ type: "settled", commands: item.commands });
    }
    forget(abandoned.filter((item) => (item.n ?? 0) <= n));
    abandoned = abandoned.filter((item) => (item.n ?? 0) > n);
    next = Math.max(next, n);
    return changed;
  }
  function connected(n: number): void {
    if (deadlineTimer !== null) clock.clearTimeout(deadlineTimer);
    deadlineTimer = null;
    setStatus("connected");
    for (const item of pending) if (item.n === null || item.n > n) submit(item);
    // The answer is to a hello from before these were given up: ask what became of them.
    if (abandoned.length) rejoin();
    else arm();
  }

  function adopt(message: SnapshotMessage): void {
    if (actor !== null && message.actor !== actor) return;
    refresh = false;
    behind = false;
    awaiting = null;
    early.clear();
    actor = message.actor;
    confirmed?.dispose();
    confirmed = createEditor({
      project: message.project,
      actor: "confirmed",
      history: { maxEntries: 0 },
      plugins,
    });
    last = message.last;
    actors.clear();
    for (const [name, n] of Object.entries(message.actors)) actors.set(name, n);
    log.length = 0;
    settle(message.n, false);
    if (!visible) {
      // The confirmed editor's snapshot opens without a second parse, and the
      // two editors share every record until an edit replaces it.
      const view = createEditor({ project: confirmed.getSnapshot(), actor, history, plugins });
      visible = view;
      view.setGate(gate);
      offVisible = view.subscribe(
        (s) => s,
        (_snapshot, commit) => captured(commit),
      );
      connected(message.n);
      resolve(view);
      return;
    }
    rebuild();
    connected(message.n);
  }
  function joined(message: JoinedMessage): void {
    // While it waits for a snapshot, no other answer says anything about this document.
    if (message.actor !== actor || !confirmed || refresh) return;
    // The entries before this answer are still on their way, or were lost. The
    // session is joined: it sends what the sequencer has not seen at once. What
    // happened to the numbers it has seen waits for those entries, and the
    // retry timer asks again if they do not come.
    if (confirmed.getSnapshot().revision < message.revision) {
      if (!awaiting || awaiting.revision < message.revision) awaiting = message;
      behind = true;
      connected(message.n);
      return;
    }
    if (
      confirmed.getSnapshot().revision === message.revision &&
      message.last !== undefined &&
      message.last !== last
    ) {
      startOver();
      return;
    }
    // At or past its revision, every entry it follows has arrived.
    behind = false;
    awaiting = null;
    if (settle(message.n, true)) rebuild();
    connected(message.n);
  }
  // An entry that arrives before one it follows waits here, by revision, and
  // applies once the missing one arrives.
  const early = new Map<number, AcceptedMessage>();
  function accepted(message: AcceptedMessage): void {
    if (!confirmed || !visible || refresh) return;
    let revision = confirmed.getSnapshot().revision;
    if (message.revision <= revision) return;
    if (message.revision !== revision + 1) {
      if (early.size < retain) early.set(message.revision, message);
      rejoin();
      return;
    }
    let next: AcceptedMessage | undefined = message;
    while (next && apply(next)) {
      revision = confirmed.getSnapshot().revision;
      for (const waiting of early.keys()) if (waiting <= revision) early.delete(waiting);
      next = early.get(revision + 1);
    }
    if (awaiting && awaiting.revision <= revision) {
      const { n } = awaiting;
      awaiting = null;
      behind = false;
      if (settle(n, true)) rebuild();
      arm();
    }
  }
  // The confirmed document is not the sequencer's: start over from its snapshot. Pending
  // transactions stay, and those it has not processed are sent again.
  function startOver(): void {
    refresh = true;
    behind = true;
    awaiting = null;
    early.clear();
    hello();
  }
  // Applies the entry after the confirmed revision. False when the confirmed
  // document no longer matches the sequencer's and the session starts over.
  function apply(message: AcceptedMessage): boolean {
    if (!confirmed || !visible) return false;
    if (message.after !== undefined && message.after !== last) {
      startOver();
      return false;
    }
    const pendingCommits = pending.flatMap((candidate) =>
      !candidate.held && candidate.commit ? [candidate.commit] : [],
    );
    const result = confirmed.dispatch(message.commands, { history: "ignore" });
    if (!result.ok || result.unchanged || result.revision !== message.revision) {
      startOver();
      return false;
    }
    last = message.id;
    log.push(message);
    while (log.length > retain) log.shift();
    actors.set(message.actor, Math.max(actors.get(message.actor) ?? 0, message.n));
    const answers = (candidate: Pending): boolean =>
      message.actor === actor && candidate.n === message.n;
    const late = abandoned.find(answers);
    if (late) {
      // Given up here and applied all the same, it is the user's own edit after all.
      abandoned = abandoned.filter((candidate) => candidate !== late);
      if (late.held) {
        applyHeld(late, message, result);
        return true;
      }
    }
    const item = pending.find(answers);
    if (item) {
      const ahead = pending.indexOf(item) > 0;
      remove(item);
      if (item.held) applyHeld(item, message, result);
      // The visible document already shows exactly this.
      else if (
        !ahead &&
        canonical(item.commands) === canonical(message.commands) &&
        (!disordered || pending.length || matched())
      )
        report({ type: "pending", count: pending.length });
      else rebuild();
      return true;
    }
    rebuild(result, pendingCommits);
    return true;
  }
  // With nothing pending, whether the visible document is the confirmed one after all.
  function matched(): boolean {
    if (!visible || !confirmed) return false;
    const same = sameDocument(visible.getSnapshot(), confirmed.getSnapshot());
    if (same) disordered = false;
    return same;
  }
  // A held transaction was accepted: apply it as the user's own edit, so it
  // enters local history, then match the confirmed document exactly.
  function applyHeld(item: Pending, message: AcceptedMessage, remoteCommit: EditCommit): void {
    if (!visible || !confirmed) return;
    const view = visible;
    const beforeVisible = view.getSnapshot();
    const appliedCommits: EditCommit[] = [];
    const applied = apart(() =>
      item.history === "undo"
        ? view.history.undo()
        : item.history === "redo"
          ? view.history.redo()
          : view.dispatch(message.commands, {
              history: item.history === "ignore" ? "ignore" : "record",
            }),
    );
    if (applied.ok && !applied.unchanged) appliedCommits.push(applied);
    if (sameDocument(view.getSnapshot(), confirmed.getSnapshot())) {
      const changes = computeTextChanges({
        beforeVisible,
        afterVisible: view.getSnapshot(),
        remoteCommit,
        pendingCommits: [],
        appliedCommits,
        pluginFields: textFields,
      });
      if (changes.length) report({ type: "text", changes });
      report({ type: "pending", count: pending.length });
    } else rebuild(null, [], beforeVisible, appliedCommits);
  }
  function rejected(message: RejectedMessage): void {
    if (message.actor !== actor) return;
    const item = pending.find((candidate) => candidate.n === message.n);
    if (!item) return;
    remove(item);
    forget([item]);
    report({
      type: "rejected",
      code: message.code,
      target: message.target,
      reason: message.reason,
      commands: item.commands,
    });
    if (item.held) report({ type: "pending", count: pending.length });
    else rebuild();
  }

  function receive(message: SyncMessage): void {
    if (disposed || !isMessage(message)) return;
    if (message.type === "snapshot") adopt(message);
    else if (message.type === "joined") joined(message);
    else if (message.type === "accepted") accepted(message);
    else if (message.type === "rejected") rejected(message);
    else if (message.type === "presence" && message.actor !== actor)
      report({ type: "presence", actor: message.actor, state: message.state });
    else if (message.type === "refused") report({ type: "refused", reason: message.reason });
  }

  // A local edit the gate let through.
  function captured(commit: EditCommit): void {
    if (commit.history === "replace" || mine.has(commit.commands)) return;
    enqueue({
      n: null,
      commands: commit.commands,
      history: commit.history,
      commit,
      held: false,
      sentAt: null,
    });
  }
  function gate(transaction: GatedTransaction): GateDecision {
    if (own) {
      own = false;
      mine.add(transaction.commands);
      return "commit";
    }
    if (status !== "connected" && policy !== "queue") return { readOnly: "offline" };
    // An undo is told by its place in history, where a held transaction has none until it is
    // accepted: the entry this one takes back would not be the newest by then. An abandoned one
    // may still turn out to have been applied.
    if (
      (transaction.history === "undo" || transaction.history === "redo") &&
      [...pending.filter((item) => item.held), ...abandoned].some(
        (item) => item.history !== "ignore",
      )
    )
      return { readOnly: "held" };
    if (policy !== "confirmed") return "commit";
    enqueue({
      n: null,
      commands: transaction.commands,
      history: transaction.history,
      commit: null,
      held: true,
      sentAt: null,
    });
    return "hold";
  }

  function abandon(items: readonly Pending[]): void {
    abandoned.push(...items.filter((item) => item.n !== null));
    forget(items.filter((item) => item.n === null));
  }
  function discard(items: readonly Pending[]): void {
    for (const item of items) remove(item);
    abandon(items);
    report({ type: "discarded", transactions: items.map((item) => item.commands) });
    report({ type: "pending", count: pending.length });
  }
  // The reconnect deadline passed: unconfirmed edits roll back as one commit.
  function rollback(): void {
    deadlineTimer = null;
    if (status === "connected" || !pending.length) return;
    const items = pending.splice(0);
    abandon(items);
    rebuild();
    report({ type: "rolled-back", transactions: items.map((item) => item.commands) });
  }

  let off = transport.onMessage(receive);
  hello();

  return {
    ready,
    get editor() {
      return visible;
    },
    get actor() {
      return actor;
    },
    get status() {
      return status;
    },
    get pending() {
      return pending.length;
    },
    get revision() {
      return confirmed?.getSnapshot().revision ?? null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    presence(state) {
      if (status === "connected" && actor !== null)
        transport.send({ type: "presence", actor, state });
    },
    disconnect() {
      if (disposed || status === "disconnected") return;
      off();
      stopTimer();
      setStatus("disconnected");
      if (policy === "online" && pending.length && deadlineTimer === null)
        deadlineTimer = clock.setTimeout(rollback, deadline);
      if (policy === "confirmed") {
        const held = pending.filter((item) => item.held);
        if (held.length) discard(held);
      }
    },
    reconnect(next) {
      if (disposed) return;
      off();
      transport = next;
      // Entries and answers that wait here came from the last connection. Its sequencer may be
      // gone, and what it said past the confirmed revision with it.
      early.clear();
      awaiting = null;
      off = transport.onMessage(receive);
      setStatus("connecting");
      hello();
    },
    state() {
      if (!confirmed) return null;
      return {
        project: confirmed.getSnapshot(),
        actors: Object.fromEntries(actors),
        log: [...log],
        last,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      stopTimer();
      if (deadlineTimer !== null) clock.clearTimeout(deadlineTimer);
      visible?.setGate(null);
      offVisible();
      confirmed?.dispose();
      listeners.clear();
      fail(new Error("Session disposed"));
    },
  };
}
