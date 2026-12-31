import type { JournalReply } from '../../ai/journal';
import type { DraftConcern } from '../../core/sync/concern-send';
import { type DraftBody } from '../../app/drafts';
import type { ProfileSession } from '../../app/runtime';
import { HEX32, HEX64, itemKey, newId, type Snapshot } from '../../core';
import { startRecording, type RecordingSession } from '../../platform/browser/capture';
import { type FileLike, pickFiles } from '../../platform/browser/files';
import { clearCameraPhotos } from '../../platform/camera-photos';
import {
  assertRoomFor,
  bytesSource,
  type FileSource,
  type MediaBlob,
  MediaError,
  mediaTypeOf,
  type MediaReference,
  type MediaType,
  type ProcessedMedia,
  processAudio,
  processFile,
  processVideo,
} from '../../platform/browser/media';
import { entryDetail, projects, type MediaRef } from '../../views';
import type { BlobSource } from './blob';
import { logPlatform, todayLocal } from './browser';
import { droppedPhotos } from './drop';
import { mediaErrorMessage, saveErrorMessage } from './errors';
import { leaveBlocked } from './leave';
import type { UnderWay } from '../shell/under-way';
import { deleteEntryRequest, editEntryRequests, type EntryBase, entryGone, entryTier, type EntryValues, newEntryRequests, nearCap, type NewProject, rawFields } from './requests';
import { saveShown } from '../share/ask';
import { type Shown, shownItem, tierReaders } from '../share/widening';
import { t } from '../t';
import { nextPrompt, treeTurns, type TreeContext, type TreePrompt } from '../../core/tree';
import { type GuideDraft, promptText, readGuideDraft } from './guidance';
import { tickRequest } from '../plan/requests';

// The state of one entry being written or edited (spec 07 §2-§4, §6, §7): the fields, the media, the done screen's project choices, the
// draft that keeps it safe, and the save. A Svelte component renders it; everything the screen does goes through here.

export type Step = 'write' | 'done';

export interface EditorMedia {
  ref: MediaReference;
  /** The ciphertext this editor holds for it; empty for media the entry already has stored. */
  blobs: MediaBlob[];
  existing: boolean;
}

export interface EditorInit {
  kind: 'new' | 'edit';
  id: string;
  /** The person whose log it is (the author: only the owner writes an entry, spec 06 §4). */
  owner: string;
  date?: string;
  title?: string;
  summary?: string;
  concern?: DraftConcern;
  suggestedTicks?: string[];
  text?: string;
  media?: EditorMedia[];
  projectIds?: string[];
  /** The projects a new one was opened for: those links alone are nothing written, so they leave no draft. */
  linkedFrom?: string[];
  newProjects?: NewProject[];
  step?: Step;
  mode?: 'write' | 'guided_tree' | 'guided_ai';
  turns?: EntryValues['turns'];
  eventIds?: string[];
  guide?: GuideDraft | null;
  suggestedProjects?: string[];
  /**
   * What the entry stored says, for an edit: the baseline "has anything changed" is judged against (spec 07 §7 "an edit draft compares against
   * the stored entry, never against itself"). A resumed draft carries its own values in the fields above and the stored ones here.
   * Absent: the fields above are the baseline (a fresh edit, or a new entry).
   */
  base?: Pick<EditorInit, 'date' | 'title' | 'text' | 'media' | 'projectIds' | 'turns'>;
  /**
   * What the stored entry said when this edit began, which a save judges "changed" against so that a change made on another device meanwhile is not
   * put back (R9-01). A resumed draft carries it from the draft; absent (a fresh edit, or a draft from before it was kept) the baseline above is used.
   */
  opened?: EntryBase;
  /** Who the person was told can read the entry when it was opened or begun, and what it held then (08 §4 "The question"). A draft carries it; one from before it was kept says nobody, so its save asks. */
  shown?: Shown;
  /** Set by `initFromDraft`: this editor was started from a stored draft, which `drafts.track` then counts as written (spec 07 §7). */
  resumedDraft?: boolean;
}

export const newEntryId = (): string => newId(logPlatform().rng);

/** The views' shape of a media reference, for showing one the editor holds. */
export function shownMedia(ref: MediaReference): MediaRef {
  return {
    mediaId: ref.media_id,
    type: ref.type,
    mime: ref.mime,
    size: ref.size,
    sha256: ref.sha256,
    key: ref.key,
    ...(ref.width !== undefined ? { width: ref.width } : {}),
    ...(ref.height !== undefined ? { height: ref.height } : {}),
    ...(ref.duration_s !== undefined ? { durationS: ref.duration_s } : {}),
    ...(ref.poster ? { poster: { sha256: ref.poster.sha256, key: ref.poster.key, mime: ref.poster.mime } } : {}),
    ...(ref.transcript !== undefined ? { transcript: ref.transcript } : {}),
  };
}

/** An entry that was deleted while its edit was open. */
class Gone extends Error {}

const cites = (ref: MediaReference): string[] => [ref.sha256, ...(ref.poster ? [ref.poster.sha256] : [])];

export class EntryEditor {
  readonly kind: 'new' | 'edit';
  readonly id: string;
  readonly owner: string;

  date = $state('');
  title = $state('');
  summary = $state('');
  suggestedTicks = $state.raw<string[]>([]);
  private concern: DraftConcern | undefined;
  text = $state('');
  media = $state.raw<EditorMedia[]>([]);
  /** The existing projects the entry links to. */
  projectIds = $state.raw<string[]>([]);
  /** Projects typed in on the done screen; they are created when the entry is saved. */
  newProjects = $state.raw<NewProject[]>([]);
  step = $state<Step>('write');

  /** A message for the person (already in their words), or null. */
  error = $state<string | null>(null);
  /** A file is being made ready. */
  busy = $state(false);
  saving = $state(false);
  draftFailed = $state(false);
  /** A recording in progress, with its seconds so far. */
  recording = $state<{ kind: 'audio' | 'video'; elapsed: number } | null>(null);
  /** A recording is being started (the microphone prompt, the recorder's self-test): a second press does nothing until it is over. */
  starting = $state(false);

  mode = $state<'write' | 'guided_tree' | 'guided_ai'>('write');
  turns = $state.raw<NonNullable<EntryValues['turns']>>([]);
  eventIds = $state.raw<string[]>([]);
  guide = $state.raw<GuideDraft | null>(null);
  suggestedProjects = $state.raw<string[]>([]);
  answering = $state(false);
  ticking = $state(false);
  tickToast = $state<{ id: string; title: string } | null>(null);
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  private rec: RecordingSession | null = null;
  /** Replies that wait until nothing is under way (`letOn`). */
  private waiting: (() => void)[] = [];
  /** The files being made ready. Each belongs to a round; `dropUnfinished` starts a new one, and what an older round still brings is thrown away. */
  private readonly jobs = new Set<Promise<void>>();
  private round = 0;
  /** The last thing added or recorded could not be kept (its reason is in `error`). */
  private mediaFailed = false;
  private untrack: (() => void) | null = null;
  private readonly base: string;
  private readonly opened: EntryBase;
  private shown: Shown;
  private readonly resumedHashes: string[] | null;
  private disposed = false;

  private readonly linkedFrom: readonly string[];

  constructor(
    private readonly session: ProfileSession,
    init: EditorInit,
    private readonly viewer: string,
  ) {
    this.kind = init.kind;
    this.id = init.id;
    this.owner = init.owner;
    this.date = init.date ?? todayLocal();
    this.title = init.title ?? '';
    this.text = init.text ?? '';
    this.summary=init.summary ?? '';
    this.concern=init.concern;
    this.suggestedTicks=init.suggestedTicks ?? [];
    this.media = init.media ?? [];
    this.projectIds = init.projectIds ?? [];
    this.linkedFrom = init.linkedFrom ?? [];
    this.newProjects = init.newProjects ?? [];
    this.step = init.step ?? 'write';
    this.mode = init.mode ?? 'write';
    this.turns = init.turns ?? [];
    this.eventIds = init.eventIds ?? [];
    this.guide = init.guide ?? null;
    this.suggestedProjects = init.suggestedProjects ?? this.guide?.suggested ?? [];
    if (this.guide && this.guide.question === '') this.refreshQuestion();
    this.base = this.baseKey(init.base ?? init);
    const from = init.base ?? init;
    this.opened = init.opened ?? { date: from.date ?? this.date, title: from.title ?? '', text: from.text ?? '', media: (from.media ?? []).map((m) => m.ref), projectIds: [...(from.projectIds ?? [])], ...(from.turns ? { turns: [...from.turns] } : {}) };
    this.shown = init.shown ?? (init.resumedDraft === true || init.kind === 'edit' ? { item: init.id, readers: [], facts: [] } : this.showing());
    this.resumedHashes = init.resumedDraft === true ? this.media.flatMap((m) => m.blobs.map((b) => b.sha256)) : null;
  }

  /** Who will read a new entry with the projects chosen now: what the page says beside them. */
  private showing(): Shown {
    let readers: string[] = [];
    try {
      const snap = this.session.fathom().snapshot();
      if (snap) readers = tierReaders(snap, this.owner, entryTier(snap, this.owner, this.projectIds.some(this.sharedIn(snap))));
    } catch { /* the session is closing: nobody was told anything, so a save would ask */ }
    return { item: this.id, readers };
  }

  private sharedIn(snap: Snapshot): (id: string) => boolean {
    const rows = projects(snap, this.owner, this.viewer);
    return (id) => rows.find((r) => r.id === id)?.shared === true;
  }

  private baseKey(v: { date?: string; title?: string; text?: string; media?: EditorMedia[]; projectIds?: string[]; turns?: EntryValues['turns'] }): string {
    return JSON.stringify([v.date, v.title ?? '', v.text ?? '', (v.media ?? []).map((m) => [m.ref.media_id, m.ref.transcript ?? null]), v.projectIds ?? [], v.turns ?? []]);
  }

  // ---- drafts (spec 07 §7) ---------------------------------------------------------------------------------------------------

  /** Starts keeping a draft: opens the drafts key and registers the editor. Call once; `dispose` ends it. */
  async start(): Promise<void> {
    await this.session.drafts.open();
    if (this.disposed) return;
    this.untrack = this.session.drafts.track(this.id, purpose => this.draftBody(purpose), {
      resumed: this.resumedHashes === null ? undefined : { hashes: this.resumedHashes },
      onWriteFailure: (failed) => { this.draftFailed = failed; },
    });
  }

  retryDraft(): Promise<void> {
    return this.session.drafts.flush(this.id);
  }

  /** The editor changed: the draft is written three seconds after the last change. Called from an effect that reads the fields. */
  changed(): void {
    this.session.drafts.touch(this.id);
  }

  /** What is worth keeping, or null when there is nothing (an empty new entry, or an edit that has not changed anything). */
  draftBody(purpose: 'write' | 'erasure' = 'write'): DraftBody | null {
    const nothing = this.turns.length === 0 && (this.guide === null || (this.guide.answers.length === 0 && this.guide.input === '')) && this.text === '' && this.title.trim() === '' && this.media.length === 0 && this.projectIds.every((id) => this.linkedFrom.includes(id)) && this.newProjects.length === 0;
    if (this.kind === 'new' && nothing) return null;
    if (purpose === 'write' && this.kind === 'edit' && this.newProjects.length === 0 && this.baseKey(this) === this.base) return null;
    return {
      kind: this.kind,
      owner: this.owner,
      fields: { summary:this.summary,suggestedTicks:this.suggestedTicks,...(this.concern ? {concern:this.concern} : {}),date: this.date, title: this.title, text: this.text, mode: this.mode, turns: [...this.turns], eventIds: [...this.eventIds], guide: this.guide, suggestedProjects: [...this.suggestedProjects], projectIds: [...this.projectIds], newProjects: [...this.newProjects], step: this.step, shown: this.shown, ...(this.kind === 'edit' ? { opened: this.opened } : {}) },
      media: this.media.map((m) => ({ ref: m.ref, blobs: m.existing ? [] : m.blobs, cites: cites(m.ref) })),
    };
  }

  /** Stops tracking (writing the last state) and drops any recording, and any file not yet ready. */
  dispose(): void {
    this.disposed = true;
    this.clearTickToast();
    this.dropUnfinished();
    this.letOn();
    this.untrack?.();
    this.untrack = null;
  }

  // ---- offline guidance (spec 11) --------------------------------------------------------------------------------------------

  get prompt(): TreePrompt | null {
    return this.guide === null ? null : nextPrompt(this.guide.context, this.guide.answers);
  }

  private refreshQuestion(): void {
    const guide = this.guide;
    const prompt = this.prompt;
    if (guide) this.guide = { ...guide, question: prompt ? promptText(prompt) : '' };
  }

  setGuideInput(input: string): void {
    if (this.guide) this.guide = { ...this.guide, input };
  }

  setWritingFor(name: string | null): void {
    if (!this.guide) return;
    const context: TreeContext = { ...this.guide.context, writingFor: name ?? undefined };
    this.guide = { ...this.guide, context };
    this.refreshQuestion();
  }

  selectSuggestion(id: string): void {
    if (!this.guide) return;
    const selected = this.guide.selected.includes(id) ? this.guide.selected.filter((p) => p !== id) : [...this.guide.selected, id];
    this.guide = { ...this.guide, selected };
  }

  /** An explicit answer is the only way a tree can tick a to-do. A failed save leaves the prompt and input in place. */
  async answerGuide(text: string, choice?: string, finish = false): Promise<void> {
    const guide = this.guide;
    const prompt = this.prompt;
    if (!guide || !prompt || this.answering || this.busy || this.starting || this.recording) return;
    this.answering = true;
    this.error = null;
    try {
      if (prompt.kind === 'todo' && choice === 'yes' && prompt.itemId) {
        if (!(await this.tickTodo(prompt.itemId, true))) return;
      }
      const selected = prompt.kind === 'projects' ? (choice === 'skip' ? [] : [...guide.selected]) : undefined;
      if (selected && selected.length > 0) {
        const names = selected.map((id) => guide.context.projects.find((p) => p.id === id)?.title ?? t('guidance.choice.newProject'));
        text = [text, ...names].filter((s) => s !== '').join('\n');
      }
      const answers = [...guide.answers, { node: prompt.node, question: guide.question, text, ...(choice ? { choice } : {}), ...(selected ? { selected } : {}) }];
      const suggested = prompt.kind === 'projects' ? selected ?? [] : guide.suggested;
      this.suggestedProjects = suggested;
      this.guide = { ...guide, answers, input: '', selected: [], suggested };
      this.turns = [...this.turns,...treeTurns([answers.at(-1)!])];
      const event = prompt.kind === 'text' ? guide.context.events.find((e) => e.id === prompt.itemId) : undefined;
      const eventId = event?.eventId ?? event?.id;
      if (eventId && HEX32.test(eventId)) this.eventIds = [...new Set([...this.eventIds, eventId])];
      this.refreshQuestion();
      if (finish || this.prompt === null) this.toDone();
      this.changed();
    } finally {
      this.answering = false;
      this.letOn();
    }
  }

  pendingJournalTurns(): NonNullable<EntryValues['turns']> {
    const guide=this.guide;
    if(!guide || (!guide.input && !guide.aiQuestion)) return [];
    const node=guide.aiQuestion ? 'ai:'+this.turns.length : this.prompt?.node;
    if (!node) return [];
    return treeTurns([{node, question:guide.aiQuestion ?? guide.question,text:guide.input}])
      .map(t=>({...t,from:guide.aiQuestion && t.from==='fathom' ? 'ai' as const : t.from}));
  }

  keepAiAnswer() {
    if(!this.guide?.aiQuestion) return;
    this.turns=[...this.turns,...this.pendingJournalTurns()];
    const {aiQuestion:_question,...guide}=this.guide;
    this.guide={...guide,input:''};
    if(!this.prompt) this.toDone();
    this.changed();
  }

  rememberJournalUse(packet?: DraftConcern) {
    this.mode = 'guided_ai';
    if (packet) this.concern = packet;
    this.changed();
  }

  /** While the person records, or a file, an answer or the entry itself is being kept, no answer can be taken and the question may not change under them. */
  private get occupied(): boolean {
    return !this.disposed && (this.saving || this.starting || this.recording !== null || this.busy || this.answering);
  }

  private letOn(): void {
    if (this.occupied) return;
    const waiting = this.waiting;
    this.waiting = [];
    for (const go of waiting) go();
  }

  /** Takes in the AI's reply: at once, or when a recording or a file under way is over. `wanted` says, at that moment, whether it still answers what is written. */
  async applyJournal(reply: JournalReply, wanted: () => boolean = () => true) {
    while (this.occupied) await new Promise<void>((go) => this.waiting.push(go));
    if (this.disposed || !wanted()) return;
    const guide=this.guide;
    if(reply.say && guide) {
      if(guide.aiQuestion) this.keepAiAnswer();
      else if(guide.input) await this.answerGuide(guide.input);
      this.mode='guided_ai';
      if(reply.done) {
        this.turns=[...this.turns,{from:'ai',text:reply.say}];
        this.toDone();
      } else {
        this.step='write';
        // Taking the answer above emptied the box. If it was not taken, what is typed stays in it.
        this.guide={...this.guide!,aiQuestion:reply.say};
      }
    }
    if(reply.title && reply.summary) {
      this.mode='guided_ai'; this.title=reply.title; this.summary=reply.summary;
    }
    this.suggestedProjects=[...new Set([...this.suggestedProjects,...reply.projects])];
    this.suggestedTicks=[...new Set([...this.suggestedTicks,...reply.todos])];
    this.changed();
  }

  async finishGuide(): Promise<void> {
    if (this.starting || this.recording !== null) return;
    if(this.guide?.aiQuestion) { this.keepAiAnswer(); this.toDone(); return; }
    if (this.prompt && this.guide) await this.answerGuide(this.guide.input, undefined, true);
    else this.toDone();
  }

  /** The last index of the answer that starts at `index`: an answer cut into several turns at the wire limit is consecutive person turns of one node. */
  private answerEnd(index: number): number {
    const first = this.turns[index];
    let end = index;
    if (first?.from === 'person') while (this.turns[end + 1]?.from === 'person' && this.turns[end + 1]!.node === first.node) end++;
    return end;
  }

  /** The transcript as the editor shows it: each answer as one piece (`index` is where it starts in `turns`), however many turns it is stored in. */
  get transcript(): { from: 'fathom' | 'ai' | 'person'; index: number; text: string }[] {
    const out: { from: 'fathom' | 'ai' | 'person'; index: number; text: string }[] = [];
    for (let i = 0; i < this.turns.length; i++) {
      const end = this.answerEnd(i);
      out.push({ from: this.turns[i]!.from, index: i, text: this.turns.slice(i, end + 1).map((turn) => turn.text).join('') });
      i = end;
    }
    return out;
  }

  /** Saved guided entries are edited as a transcript; earlier questions remain exact. `text` is the whole answer that starts at `index`. */
  editTurn(index: number, text: string): void {
    if (this.turns[index]?.from !== 'person') return;
    // Each stored turn is bounded by the wire format; the writer never truncates an answer. The answer's own turns are all replaced, so its order holds.
    const updated = [...this.turns];
    const turn = updated[index]!;
    const chunks: typeof updated = [];
    let start = 0;
    do {
      let end = Math.min(start + 10000, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
      chunks.push({ ...turn, text: text.slice(start, end) });
      start = end;
    } while (start < text.length);
    updated.splice(index, this.answerEnd(index) - index + 1, ...chunks);
    this.turns = updated;
    this.guide = null;
  }

  clearTickToast(): void {
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = null;
    this.tickToast = null;
  }

  async tickTodo(id: string, on: boolean, title?: string): Promise<boolean> {
    if (this.ticking || this.disposed) return false;
    this.ticking = true;
    try {
      const fathom = this.session.fathom();
      const snap = fathom.snapshot();
      if (!snap) { this.error = t('errors.saveFailed'); return false; }
      const state = snap.model.items.get(itemKey(this.owner, id, 'todo'))?.result.state;
      if (!state || state.tombstoned) { this.error = t('errors.notFound'); return false; }
      // An unrelated later tick must never be undone by this editor's old toast.
      if (!on && (!state.done || !state.doneCites.includes(this.id))) { this.clearTickToast(); return true; }
      if (on && state.done) return true;
      const request = tickRequest(snap, this.owner, id, on ? 'tick' : 'untick');
      if (!request) { this.error = t('errors.notFound'); return false; }
      request.content = { ...request.content, cites: [this.id] };
      const result = await fathom.save(request);
      if (!result.ok) { this.error = saveErrorMessage(result); return false; }
      this.clearTickToast();
      if (on) {
        this.tickToast = { id, title: title ?? this.guide?.context.todos.find((t) => t.id === id)?.title ?? '' };
        this.toastTimer = setTimeout(() => this.clearTickToast(), 10000);
      }
      return true;
    } catch {
      this.error = t('errors.saveFailed');
      return false;
    } finally {
      this.ticking = false;
    }
  }

  // ---- showing media ----------------------------------------------------------------------------------------------------------

  /** Where to read ciphertext: this editor's own new media first, then the store. */
  readonly source: BlobSource = async (sha256) => {
    for (const m of this.media) for (const b of m.blobs) if (b.sha256 === sha256) return b.bytes;
    try {
      return await this.session.fathom().blob(sha256);
    } catch {
      return null;
    }
  };

  // ---- media (spec 07 §5) ----------------------------------------------------------------------------------------------------

  private fail(e: unknown): void {
    this.error = mediaErrorMessage(e);
  }

  private add(p: ProcessedMedia): void {
    // Re-checked here: another file may have been added while this one was being prepared (06 §4: 20 media, 10 photos).
    assertRoomFor(
      this.media.map((m) => m.ref),
      p.ref.type,
    );
    this.media = [...this.media, { ref: p.ref, blobs: p.blobs, existing: false }];
  }

  removeMedia(mediaId: string): void {
    this.media = this.media.filter((m) => m.ref.media_id !== mediaId);
  }

  /** Photos from the picker or the camera, or audio and video files. */
  async pick(what: 'photos' | 'camera' | 'files'): Promise<void> {
    const dom = logPlatform().files;
    const picked =
      what === 'files'
        ? await pickFiles(dom, { accept: 'audio/*,video/*', multiple: true })
        : await pickFiles(dom, what === 'camera' ? { accept: 'image/*', capture: 'environment' } : { accept: 'image/*', multiple: true });
    try {
      await this.addFiles(picked);
    } finally {
      // Each file has been read, or could not be: nothing here keeps it.
      if (what === 'camera') await clearCameraPhotos();
    }
  }

  /** Whether photos may be dropped now: on the writing screen, when its own Add a photo button can be pressed. */
  get canDrop(): boolean {
    return this.step === 'write' && !this.busy && !this.starting && this.recording === null && !this.saving && !this.disposed;
  }

  /** Photos dropped on the page (spec 07 §5). Anything else dropped with them is left out, and the person is told. */
  async drop(files: readonly FileLike[]): Promise<void> {
    if (!this.canDrop || files.length === 0) return;
    const { photos, refused } = droppedPhotos(files);
    this.error = null;
    await this.addFiles(photos);
    if (refused && this.error === null) this.error = t('media.errDropPhotos');
  }

  /** Makes media ready: `busy` until every such piece of work is over, and nothing is added once the person has gone on without it. */
  private prepare(run: (add: (p: ProcessedMedia) => boolean) => Promise<void>): Promise<void> {
    const round = this.round;
    this.busy = true;
    const job = (async () => {
      try {
        await run((p) => {
          if (round !== this.round) return false;
          this.add(p);
          return true;
        });
      } catch (e) {
        if (round === this.round) {
          this.mediaFailed = true;
          this.fail(e);
        }
      }
    })().finally(() => {
      if (round !== this.round) return;
      this.jobs.delete(job);
      this.busy = this.jobs.size > 0;
      this.letOn();
    });
    this.jobs.add(job);
    return job;
  }

  /**
   * Finishes what is under way and has it in the stored draft (spec 07 §7): stops a recording, waits until everything is ready, writes the draft. False when any of it
   * could not be kept; the reason is then on the page.
   */
  async keepUnfinished(): Promise<boolean> {
    await this.stopRecording();
    while (this.jobs.size > 0) await Promise.all([...this.jobs]);
    if (this.disposed || this.mediaFailed) return false;
    return this.keepDraft();
  }

  /** Has what is written in the stored draft now (spec 07 §7). False when it could not be; the reason is then on the page. */
  async keepDraft(): Promise<boolean> {
    // An entry deleted elsewhere has no draft to keep anything in.
    if (this.goneElsewhere) {
      this.error = t('editor.deletedElsewhere');
      return false;
    }
    await this.session.drafts.flush(this.id);
    if (this.disposed) return false;
    if (this.draftFailed) return false; // the page says so, with a retry
    if (this.session.drafts.kept(this.id)) return true;
    this.error = t('drafts.writeFailed');
    return false;
  }

  /** What handing the device over would lose (spec 07 §7): a recording, a file not yet ready, or a draft that would not write. Null when there is nothing. */
  get underWay(): UnderWay | null {
    const media = leaveBlocked(this);
    if (!media && !this.draftFailed) return null;
    return {
      what: this.recording !== null ? 'recording' : 'work',
      keep: async () => {
        if (await (media ? this.keepUnfinished() : this.keepDraft())) return null;
        return (this.draftFailed ? null : this.error) ?? t('drafts.writeFailed');
      },
      drop: () => this.dropUnfinished(),
    };
  }

  /** The app is about to lock (spec 07 §7): what is under way goes into the draft while there is still a session to write it. */
  async keepBeforeLock(): Promise<void> {
    if (!leaveBlocked(this)) return;
    const recording = this.recording !== null;
    if ((await this.keepUnfinished()) && recording && !this.disposed) this.error = t('media.recordingEndedForLock');
  }

  /** Throws away a recording and any file not yet ready, at once. With `had`, also the media added since those were all there was. */
  dropUnfinished(had?: ReadonlySet<string>): void {
    this.round++;
    this.jobs.clear();
    this.busy = false;
    const rec = this.rec;
    this.rec = null;
    this.recording = null;
    rec?.cancel();
    if (had) this.media = this.media.filter((m) => had.has(m.ref.media_id));
    this.letOn();
  }

  async addFiles(files: readonly FileSource[]): Promise<void> {
    if (files.length === 0) return;
    this.error = null;
    this.mediaFailed = false;
    await this.prepare(async (add) => {
      for (const f of files) {
        const type: MediaType | null = mediaTypeOf(f.mime);
        if (type !== null)
          assertRoomFor(
            this.media.map((m) => m.ref),
            type,
          );
        add(await processFile(f, logPlatform().media));
      }
    });
  }

  /** Starts recording audio or video (spec 07 §5): the screen is kept awake and the person ends it with "I'm done". */
  async record(kind: 'audio' | 'video'): Promise<void> {
    if (this.rec !== null || this.starting) return;
    this.error = null;
    this.mediaFailed = false;
    this.starting = true;
    const step = this.step, round = this.round;
    try {
      assertRoomFor(
        this.media.map((m) => m.ref),
        kind,
      );
      const session = await startRecording(logPlatform().capture, kind, { onTick: (elapsed) => (this.recording = { kind, elapsed }) });
      // Gone, or moved on to where nothing shows it or stops it: it is let go.
      if (this.disposed || this.step !== step || this.round !== round) {
        session.cancel();
        return;
      }
      this.rec = session;
      this.recording = { kind, elapsed: 0 };
      session.finished.then(
        (r) => {
          if (this.rec === session) void this.finishRecording(kind, r);
        },
        (e: unknown) => {
          if (this.rec !== session) return; // dropped already
          this.rec = null;
          this.recording = null;
          this.letOn();
          if (e instanceof MediaError && e.code === 'Cancelled') return;
          this.mediaFailed = true;
          this.fail(e);
        },
      );
    } catch (e) {
      this.fail(e);
    } finally {
      this.starting = false;
      this.letOn();
    }
  }

  /** "I'm done": ends the recording; it is then made ready like any other file. */
  async stopRecording(): Promise<void> {
    try {
      await this.rec?.done();
    } catch {
      // `finished` reports the failure.
    }
  }

  cancelRecording(): void {
    this.rec?.cancel();
  }

  private async finishRecording(kind: 'audio' | 'video', r: { bytes: Uint8Array; mime: string; durationS: number; stoppedBy: string }): Promise<void> {
    this.rec = null;
    this.recording = null;
    await this.prepare(async (add) => {
      const deps = logPlatform().media;
      const src = bytesSource(kind === 'audio' ? 'voice-note' : 'video', r.mime, r.bytes);
      const added = add(kind === 'audio' ? await processAudio(src, deps, r.durationS) : await processVideo(src, deps, r.durationS));
      // A recording that ended itself (its microphone went away) is kept, and the person is told it did not end as they chose.
      if (added && r.stoppedBy === 'lost') this.error = t('media.recordingEndedItself');
    });
  }

  // ---- the done screen (spec 07 §3) --------------------------------------------------------------------------------------------

  /** True when there is something to save. */
  get hasContent(): boolean {
    return this.text.trim() !== '' || this.title.trim() !== '' || this.media.length > 0 || this.turns.some((t) => t.from === 'person' && t.text.trim() !== '');
  }

  /** The date is a real date, today or earlier (spec 07 §2). An edit may keep the date it opened with: an entry written further east can be dated tomorrow here. */
  get dateOk(): boolean {
    return /^\d{4}-\d{2}-\d{2}$/.test(this.date) && (this.date <= todayLocal() || (this.kind === 'edit' && this.date === this.opened.date));
  }

  /** The latest date the picker offers: today, or the later date an edit opened with, so that the form does not refuse what `dateOk` accepts. */
  latestDate(today: string): string {
    return this.kind === 'edit' && this.opened.date > today ? this.opened.date : today;
  }

  /** Near the size cap (06 §4): the editor warns before saving. Computed only for long texts, never for a short note. */
  get nearCap(): boolean {
    return (this.text.length > 20000 || this.turns.reduce((n, t) => n + t.text.length, 0) > 20000) && nearCap(this.values());
  }

  /** The entry being edited was deleted on another device (spec 07 §6). */
  private get goneElsewhere(): boolean {
    if (this.kind !== 'edit') return false;
    try {
      const snap = this.session.fathom().snapshot();
      return snap !== null && entryGone(snap, this.owner, this.id);
    } catch {
      return false; // the session is closing; a save answers for itself
    }
  }

  toDone(): void {
    // A recording's controls are on the writing screen, so it is not left while one runs or is starting.
    if (this.starting || this.recording !== null) return;
    this.error = null;
    if (this.goneElsewhere) {
      this.error = t('editor.deletedElsewhere');
      return;
    }
    if (!this.dateOk) {
      this.error = t('editor.dateFuture');
      return;
    }
    this.step = 'done';
  }

  toWrite(): void {
    this.guide = null;
    this.step = 'write';
  }

  toggleProject(id: string): void {
    this.projectIds = this.projectIds.includes(id) ? this.projectIds.filter((x) => x !== id) : [...this.projectIds, id];
    if (this.kind === 'new') this.shown = this.showing();
  }

  addProject(title: string): void {
    const name = title.trim().slice(0, 120);
    if (name === '') return;
    this.newProjects = [...this.newProjects, { id: newEntryId(), title: name }];
  }

  removeProject(id: string): void {
    this.newProjects = this.newProjects.filter((p) => p.id !== id);
  }

  private values(): EntryValues {
    return { date: this.date, title: this.title, text: this.text, summary:this.summary, media: this.media.map((m) => m.ref), projectIds: this.projectIds, mode: this.mode, turns: this.turns, eventIds: this.eventIds };
  }

  /**
   * Saves (spec 07 §3): the entry and any new project in one write, blobs with the entry. Resolves true when it is stored. When somebody would newly read it, it is asked first (08 §4), and false without an error means
   * that the person went back to the form. "Keep it private" saves a new link to a shared project and leaves the entry private.
   */
  async save(): Promise<boolean> {
    if (this.saving || this.ticking || this.starting) return false;
    this.error = null;
    if (!this.dateOk) {
      this.error = t('editor.dateFuture');
      return false;
    }
    this.saving = true;
    try {
      const fathom = this.session.fathom();
      if (fathom.snapshot() === null) {
        this.error = t('errors.saveFailed');
        return false;
      }
      // As they are at the press: a question may stay open for a while.
      const values = this.values(), newProjects = this.newProjects, blobs = this.media.filter((m) => !m.existing).flatMap((m) => m.blobs);
      const saved = await saveShown(fathom, (snap, keepPrivate) => {
        // Deleted on another device while this edit was open: there is nothing to write to. The person is told and the words stay on screen (R9-03); the stored
        // draft goes with the erasure when it reaches this device (spec 07 §7, `drafts.erased`).
        if (this.kind === 'edit' && entryGone(snap, this.owner, this.id)) throw new Gone();
        const isShared = this.sharedIn(snap), args = { snap, owner: this.owner, id: this.id, values, blobs, newProjects };
        return this.kind === 'new' ? newEntryRequests({ ...args, sharedProjectLinked: values.projectIds.some(isShared) }) : editEntryRequests({ ...args, isShared, base: this.opened, keepPrivate, rng: logPlatform().rng });
      }, { shown: this.shown, ...(this.concern && this.kind === 'new' ? { save: { concern: this.concern } } : {}) });
      if (saved === 'back') return false;
      if (saved !== 'nothing' && !saved.result.ok) {
        this.error = saveErrorMessage(saved.result, saved.requests);
        return false;
      }
      await this.session.drafts.remove(this.id);
      return true;
    } catch (e) {
      this.error = t(e instanceof Gone ? 'editor.deletedElsewhere' : 'errors.saveFailed');
      return false;
    } finally {
      this.saving = false;
      this.letOn();
    }
  }

  /** Throws the entry away, and its draft. */
  async discard(): Promise<boolean> {
    if (this.saving || this.ticking || this.disposed) return false;
    this.saving = true;
    try {
      this.rec?.cancel();
      await this.session.drafts.remove(this.id, { explicit: true });
      return true;
    } catch {
      this.error = t('drafts.discardFailed');
      return false;
    } finally {
      this.saving = false;
    }
  }
}

/**
 * The editor's starting point for an edit, read from the stored entry (spec 07 §6): its fields and media references as the entry has them.
 * Null when the entry is unknown or deleted, or the viewer may not edit it (only the owner edits, 06 §4).
 */
export function storedEditInit(snap: Snapshot, owner: string, id: string, viewer: string): EditorInit | null {
  const detail = HEX64.test(owner) ? entryDetail(snap, owner, id, viewer) : null;
  const raw = detail ? rawFields(snap, owner, id) : null;
  if (detail === null || raw === null || !detail.can.edit) return null;
  return {
    kind: 'edit',
    id,
    owner,
    date: detail.form.date,
    title: detail.form.title ?? '',
    text: detail.form.text,
    summary: detail.form.summary ?? '',
    mode: detail.form.mode,
    turns: detail.form.turns,
    eventIds: detail.form.eventIds,
    media: (Array.isArray(raw.media) ? (raw.media as MediaReference[]) : []).map((ref) => ({ ref, blobs: [], existing: true })),
    projectIds: detail.form.projectIds,
    shown: shownItem(snap, owner, id, 'entry'),
  };
}

/** What a screen hands over to keep an editor and the session's "an editor is open" mark paired (spec 14 §7, 05 §4). */
export interface EditorHostPort {
  /** True once the screen has gone away. */
  isDestroyed(): boolean;
  /** Marks an editor open; returns the function that ends the mark. */
  beginEditing(): () => void;
}

/**
 * Builds and starts an editor for a screen, keeping the open-editor mark paired with the editor on every path (review L2): the mark is
 * ended again if starting fails or the screen went away while it loaded, and the editor is disposed (so its draft is untracked). On success
 * the caller owns both and ends them when it is done.
 */
export async function startEditor(session: ProfileSession, init: EditorInit, viewer: string, host: EditorHostPort): Promise<{ editor: EntryEditor; end: () => void } | null> {
  const end = host.beginEditing();
  const editor = new EntryEditor(session, init, viewer);
  try {
    await editor.start();
  } catch (e) {
    editor.dispose();
    end();
    throw e;
  }
  if (host.isDestroyed()) {
    editor.dispose();
    end();
    return null;
  }
  return { editor, end };
}

/** Deletes an entry (spec 07 §6; the confirmation is the screen's), and its draft. Resolves an error message, or null when it is gone. */
export async function deleteEntry(session: ProfileSession, owner: string, id: string): Promise<string | null> {
  try {
    const fathom = session.fathom();
    const snap = fathom.snapshot();
    const req = snap === null ? null : deleteEntryRequest(snap, owner, id);
    if (req === null) return t('errors.notFound');
    const r = await fathom.save(req);
    if (!r.ok) return saveErrorMessage(r);
    await session.drafts.remove(id);
    return null;
  } catch {
    return t('errors.saveFailed');
  }
}

const turnList = (x: readonly unknown[]): NonNullable<EntryValues['turns']> => x.filter((v): v is NonNullable<EntryValues['turns']>[number] => typeof v === 'object' && v !== null && ['fathom', 'ai', 'person'].includes((v as { from: string }).from) && typeof (v as { text: unknown }).text === 'string');

/** Restores an editor from a draft read back from the store: the fields, and the media (blobs in memory when the draft held them). */
export function initFromDraft(id: string, body: DraftBody): EditorInit | null {
  if (!HEX64.test(body.owner) || (body.kind !== 'new' && body.kind !== 'edit')) return null;
  const f = body.fields;
  const guide = readGuideDraft(f.guide);
  if (f.guide !== undefined && f.guide !== null && guide === null) return null;
  const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);
  const media: EditorMedia[] = body.media.map((m) => ({ ref: m.ref as MediaReference, blobs: m.blobs, existing: m.blobs.length === 0 }));
  const newProjects: NewProject[] = Array.isArray(f.newProjects)
    ? f.newProjects.flatMap((p: unknown) => {
        const o = p as { id?: unknown; title?: unknown };
        return typeof o.id === 'string' && typeof o.title === 'string' ? [{ id: o.id, title: o.title }] : [];
      })
    : [];
  const o = f.opened as Partial<Record<keyof EntryBase, unknown>> | undefined | null;
  const opened: EntryBase | undefined = o && typeof o === 'object' && typeof o.date === 'string' && typeof o.title === 'string' && typeof o.text === 'string' && Array.isArray(o.media) && Array.isArray(o.projectIds)
    ? { date: o.date, title: o.title, text: o.text, media: o.media, projectIds: strs(o.projectIds), ...(Array.isArray(o.turns) ? { turns: turnList(o.turns) } : {}) }
    : undefined;
  const told = f.shown as Partial<Record<keyof Shown, unknown>> | undefined | null;
  return {
    kind: body.kind,
    id,
    owner: body.owner,
    shown: { item: id, readers: strs(told?.readers), facts: strs(told?.facts) },
    date: typeof f.date === 'string' ? f.date : undefined,
    title: typeof f.title === 'string' ? f.title : '',
    text: typeof f.text === 'string' ? f.text : '',
    summary:typeof f.summary==='string' ? f.summary:'',
    concern:f.concern && typeof f.concern==='object' && 'packet' in f.concern && typeof f.concern.packet==='string' ? {entry:id,packet:f.concern.packet} : undefined,
    suggestedTicks:strs(f.suggestedTicks),
    mode: f.mode === 'guided_tree' || f.mode === 'guided_ai' ? f.mode : 'write',
    turns: Array.isArray(f.turns) ? turnList(f.turns) : [],
    eventIds: strs(f.eventIds),
    guide,
    suggestedProjects: strs(f.suggestedProjects),
    media,
    projectIds: strs(f.projectIds),
    newProjects,
    step: f.step === 'done' ? 'done' : 'write',
    ...(opened ? { opened } : {}),
    resumedDraft: true,
  };
}
