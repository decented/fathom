<script lang="ts">
  import { onDestroy } from 'svelte';
  import { npubEncode } from 'nostr-tools/nip19';
  import proofEndpoints from '$lib/app/proof-endpoints.json';
  import { MAX_CHECK_HEIGHTS } from '$lib/core/proof/block-check';
  import { PROOF_EXTENSION, PROOF_EXTENSION_OLD, PROOF_MAX_BYTES } from '$lib/core/proof/format';
  import { hasBitcoinAnchor, mismatchedHeights, onlineHeadline, type OnlineCheck, plan, verdictOf } from '$lib/core/proof/online';
  import type { AnchorState, ProofProblem, ProofReport, ReportItem, ReportMedia, ReportVersion, VersionText } from '$lib/core/proof/verify';
  import { getLocale } from '$lib/paraglide/runtime.js';
  import { t, type MessageId } from '../t';

  // The verify screen (spec 10 §5): pick or drop a `.fathom-proof` file and check it here, with no sign-in and no profile (the layout doesn't start the app on this route). The checks
  // are the pure verify core (src/lib/core/proof/verify.ts), loaded when a file is chosen, and they use no network: a stored proof is read offline and shows the block it names or "pending", "not
  // checked against Bitcoin", and the screen never says the file checks out. The one network contact is the person's own press of "Check online with {host}" (nothing is fetched before it): it asks the
  // explorer they chose, from the shipped list, for the blocks the items name, and says each timestamp "according to {host}", since that explorer gives both the hash and the header
  // (src/lib/platform/browser/block-fetch.ts, loaded by that press alone; what the answers mean is core/proof/online.ts). A version is confirmed, not yet confirmed, or not linked to the person; only versions
  // from linked devices make up what an item says now, and text from a device not linked to the person is never shown.
  type State = { kind: 'idle' } | { kind: 'checking'; name: string } | { kind: 'failed' } | { kind: 'done'; name: string; report: ProofReport };
  let view = $state.raw<State>({ kind: 'idle' });
  let urls: string[] = [];
  let photos = $state.raw<Map<string, string>>(new Map());
  let dragging = $state(false);

  // The online check (spec 10 §5): idle until the person presses the button; one press at a time; an answer for a file or a press that has since been replaced is dropped.
  type Online = { kind: 'idle' } | { kind: 'running'; host: string } | { kind: 'done'; check: OnlineCheck };
  const explorers = proofEndpoints.explorers;
  let explorerHost = $state(explorers[0]?.host ?? '');
  let online = $state.raw<Online>({ kind: 'idle' });
  let onlineRun: AbortController | null = null;
  const onlineCheck = $derived(online.kind === 'done' ? online.check : null);
  function stopOnline(): void {
    onlineRun?.abort();
    onlineRun = null;
    online = { kind: 'idle' };
  }

  function release(): void {
    for (const u of urls) URL.revokeObjectURL(u);
    urls = [];
    photos = new Map();
  }
  onDestroy(() => {
    release();
    onlineRun?.abort();
  });

  async function checkOnline(report: ProofReport): Promise<void> {
    const host = explorerHost;
    onlineRun?.abort();
    const run = new AbortController();
    onlineRun = run;
    online = { kind: 'running', host };
    const { check, rest } = plan(report);
    let answers: OnlineCheck['answers'] = new Map();
    try {
      const { checkHeights } = await import('$lib/platform/browser/block-fetch');
      answers = await checkHeights(host, check, run.signal);
    } catch (e) {
      // Nothing was learned: every height reads as one that couldn't be checked.
      console.error(e);
    }
    if (onlineRun !== run || run.signal.aborted) return;
    onlineRun = null;
    online = { kind: 'done', check: { host, answers, skipped: new Set(rest) } };
  }

  async function check(file: File): Promise<void> {
    release();
    stopOnline();
    view = { kind: 'checking', name: file.name };
    let report: ProofReport;
    try {
      const core = await import('$lib/core/proof/verify');
      // spec 10 §4: at most 100 MB; a bigger file is refused before it is read.
      report = file.size > PROOF_MAX_BYTES ? core.proofTooLarge() : core.verifyProof(new Uint8Array(await file.arrayBuffer()));
    } catch (e) {
      // The check never throws on a file; this is the page failing to load it or the browser failing to read the file.
      console.error(e);
      view = { kind: 'failed' };
      return;
    }
    const shown = new Map<string, string>();
    for (const item of report.items) {
      for (const m of item.media) {
        if (!m.photo || !m.mime) continue;
        const url = URL.createObjectURL(new Blob([m.photo as BlobPart], { type: m.mime }));
        urls.push(url);
        shown.set(m.sha256, url);
      }
    }
    photos = shown;
    view = { kind: 'done', name: file.name, report };
  }

  function picked(e: Event & { currentTarget: HTMLInputElement }): void {
    const file = e.currentTarget.files?.[0];
    if (file) void check(file);
  }
  function dropped(e: DragEvent): void {
    e.preventDefault();
    dragging = false;
    const file = e.dataTransfer?.files?.[0];
    if (file) void check(file);
  }
  function over(e: DragEvent): void {
    e.preventDefault();
    dragging = true;
  }

  const short = (hex: string): string => `${hex.slice(0, 8)}…${hex.slice(-8)}`;
  const npub = (hex: string): string => {
    try {
      return npubEncode(hex);
    } catch {
      return hex;
    }
  };
  const day = (sec: number): string => new Date(sec * 1000).toLocaleDateString(getLocale(), { day: 'numeric', month: 'long', year: 'numeric' });
  const kindOf: Record<ReportItem['type'], MessageId> = { entry: 'verify.kindEntry', project: 'verify.kindProject', todo: 'verify.kindTodo' };
  const turnOf: Record<string, MessageId> = { fathom: 'verify.turnFathom', ai: 'verify.turnAi', person: 'verify.turnPerson' };

  function problemText(p: ProofProblem, who: string): string {
    switch (p.kind) {
      case 'unreadable': return t('verify.problem.unreadable');
      case 'too-large': return t('verify.problem.tooLarge');
      case 'newer': return t('verify.problem.newer');
      case 'limits': return t('verify.problem.limits');
      case 'empty': return t('verify.problem.empty');
      case 'no-batch': return t('verify.problem.noBatch', { name: who });
      case 'misfiled': return t('verify.problem.misfiled', { device: short(p.device) });
      case 'removal': return t('verify.problem.removal', { device: short(p.device) });
      case 'part-withheld': return t('verify.problem.partWithheld');
      case 'media-unnamed': return t('verify.problem.mediaUnnamed');
      case 'signature': return t('verify.problem.signature');
      case 'batch-shape': return t('verify.problem.batchShape', { device: short(p.device) });
      case 'batch-signer': return t('verify.problem.batchSigner', { device: short(p.device), n: p.n });
      case 'gap': return t('verify.problem.gap', { device: short(p.device), n: p.n });
      case 'fork': return t('verify.problem.fork', { device: short(p.device), n: p.n });
      case 'link': return t('verify.problem.link');
      case 'binding': return t('verify.problem.binding', { device: short(p.device) });
      case 'statement': return t('verify.problem.statement', { device: short(p.device) });
      case 'not-linked': return t('verify.problem.notLinked', { device: short(p.device), name: who });
      case 'not-in-batch': return t('verify.problem.notInBatch');
      case 'beyond-cut': return t('verify.problem.beyondCut');
      case 'key': return t('verify.problem.key');
      case 'mismatch': return t('verify.problem.mismatch');
      case 'duplicate': return t('verify.problem.duplicate');
      case 'media': return t('verify.problem.media');
      case 'timestamp': return t('verify.problem.timestamp');
      case 'timestamp-batch': return t('verify.problem.timestampBatch');
      case 'timestamp-unreadable': return t('verify.problem.timestampUnreadable');
      case 'timestamps-over': return t('verify.problem.timestampsOver');
    }
  }

  // The headline: offline, how many items carry a Bitcoin timestamp, not checked; after an explorer has answered, how many match it, or that the file has problems (a mismatch). A check that couldn't be made leaves the offline headline.
  function headlineOf(r: ProofReport, o: OnlineCheck | null): { text: string; bad: boolean } {
    const checked = o ? onlineHeadline(r, o) : null;
    if (o && checked?.kind === 'matching') return { text: t('verify.headline.online', { n: checked.n, m: checked.m, host: o.host }), bad: false };
    if (r.headline.kind === 'bitcoin' && checked?.kind !== 'problems') return { text: t('verify.headline.bitcoin', { n: r.headline.n, m: r.headline.m }), bad: false };
    return { text: t('verify.headline.problems'), bad: true };
  }

  const anchorText = (a: AnchorState): string => (a.kind === 'bitcoin' ? t('verify.bitcoinBlock', { n: a.height }) : a.kind === 'pending' ? t('verify.timestampPending') : t('verify.noTimestamp'));
  // What an item's anchor line says once an explorer has answered: matching ("according to {host}", with the block's date), the problem, or the offline line it had, with a note why it was not checked.
  const verdictFor = (a: AnchorState) => (onlineCheck ? verdictOf(a, onlineCheck) : null);
  function anchorLine(a: AnchorState): string {
    const v = verdictFor(a);
    if (a.kind !== 'bitcoin' || !onlineCheck || !v) return anchorText(a);
    if (v.kind === 'match') return t('verify.online.anchored', { n: a.height, date: day(v.time), host: onlineCheck.host });
    if (v.kind === 'mismatch') return t('verify.online.mismatch', { n: v.height, host: onlineCheck.host });
    return anchorText(a);
  }
  function anchorNote(a: AnchorState): string | null {
    const v = verdictFor(a);
    if (a.kind !== 'bitcoin' || !onlineCheck || !v) return null;
    if (v.kind === 'failed') return t('verify.online.failed', { n: v.height, host: onlineCheck.host });
    if (v.kind === 'skipped') return t('verify.online.skipped', { n: v.height, max: MAX_CHECK_HEIGHTS });
    return null;
  }
  // The file's name for the person is the file's own claim; the key is what the checks tie things to, and both are shown in Integrity.
  const whoOf = (r: ProofReport): string => r.name || t('verify.thePerson');
  function stateText(v: ReportVersion, r: ProofReport): string {
    switch (v.state) {
      case 'confirmed': return v.signer === r.person ? t('verify.confirmedByPerson', { n: v.batchN ?? 0, name: whoOf(r) }) : t('verify.confirmedByGuardian', { n: v.batchN ?? 0, key: short(v.signer ?? '') });
      case 'pending': return t('verify.notConfirmed');
      case 'unlinked': return t('verify.notLinked', { name: whoOf(r) });
      case 'refused': return t('verify.refused');
    }
  }
  const mediaText = (m: ReportMedia): string => (!m.opens ? t('verify.mediaBad') : m.tie === 'named' ? t('verify.mediaSigned') : m.tie === 'withheld' ? t('verify.mediaUnsigned') : t('verify.mediaUnnamed'));
  // How a version's device is tied to the person: through the person's own batches, through a guardian's, or both (each is said when it is true).
  function linkedText(keys: readonly string[], r: ProofReport): string[] {
    const own = keys.includes(r.person ?? '');
    const guardians = keys.filter((k) => k !== r.person).map(short);
    const out: string[] = [];
    if (own) out.push(t('verify.linkedOwn', { name: whoOf(r) }));
    if (guardians.length === 1) out.push(t('verify.linkedGuardian', { key: guardians[0]! }));
    else if (guardians.length > 1) out.push(t('verify.linkedGuardians', { key: guardians.join(', ') }));
    return out;
  }
  const opText = (op: string): string | null => (op === 'tombstone' ? t('verify.opRemoved') : op === 'tick' ? t('verify.opTicked') : op === 'untick' ? t('verify.opUnticked') : null);
</script>

<svelte:head>
  <title>{t('verify.title')}</title>
</svelte:head>

{#snippet body(shown: VersionText)}
  {#if opText(shown.op)}<p>{opText(shown.op)}</p>{/if}
  {#if shown.title}<p class="title">{shown.title}</p>{/if}
  {#if shown.status}<p>{t('verify.status', { status: shown.status })}</p>{/if}
  {#if shown.text}<p class="text">{shown.text}</p>{/if}
  {#if shown.turns}
    <ul class="turns">
      {#each shown.turns as turn, i (i)}<li><span class="who">{turnOf[turn.from] ? t(turnOf[turn.from]!) : turn.from}</span> {turn.text}</li>{/each}
    </ul>
  {/if}
  {#if shown.summary}<p class="text">{shown.summary}</p>{/if}
{/snippet}

{#snippet version(v: ReportVersion, r: ProofReport)}
  <p class="state">
    <span class:bad={v.state === 'unlinked' || v.state === 'refused'}>{stateText(v, r)}</span>
    {#if v.state === 'confirmed'}<span class:bad={verdictFor(v.anchor)?.kind === 'mismatch'}>{anchorLine(v.anchor)}</span>{/if}
    <span>{t('verify.signedOn', { date: day(v.createdAt) })}</span>
  </p>
  {#if v.state === 'pending'}<p class="state">{#each linkedText(v.linkedBy, r) as line (line)}<span>{line}</span>{/each}</p>{/if}
  {#if v.shown}{@render body(v.shown)}{/if}
{/snippet}

<main class="verify">
  <h1>{t('verify.title')}</h1>
  <p>{t('verify.intro', { ext: PROOF_EXTENSION })}</p>

  <div class="pick" class:dragging role="group" aria-labelledby="verify-file-label" ondragover={over} ondragleave={() => (dragging = false)} ondrop={dropped}>
    <label id="verify-file-label" for="verify-file">{t('verify.pick')}</label>
    <input id="verify-file" type="file" accept={`${PROOF_EXTENSION},${PROOF_EXTENSION_OLD},.json,application/json`} onchange={picked} />
    <p class="muted">{t('verify.drop')}</p>
  </div>

  <div role="status">
    {#if view.kind === 'checking'}<p>{t('verify.checking', { name: view.name })}</p>{/if}
    {#if view.kind === 'failed'}<p class="bad">{t('verify.failed')}</p>{/if}
    {#if online.kind === 'running'}<p>{t('verify.online.running', { host: online.host })}</p>{/if}
    {#if view.kind === 'done'}
      {@const h = headlineOf(view.report, onlineCheck)}
      <h2 class="headline" class:bad={h.bad}>{h.text}</h2>
    {/if}
  </div>

  {#if view.kind === 'done'}
    {@const r = view.report}
    {@const wrong = onlineCheck ? mismatchedHeights(r, onlineCheck) : []}
    {#if hasBitcoinAnchor(r)}
      <section class="box online" aria-labelledby="verify-online">
        <h2 id="verify-online">{t('verify.online.title')}</h2>
        <p>{t('verify.online.explain')}</p>
        <p>
          <label for="verify-explorer">{t('verify.online.explorer')}</label>
          <select id="verify-explorer" bind:value={explorerHost} disabled={online.kind === 'running'}>
            {#each explorers as e (e.host)}<option value={e.host}>{e.host}</option>{/each}
          </select>
        </p>
        <button type="button" class="primary" disabled={online.kind === 'running'} onclick={() => void checkOnline(r)}>{t('verify.online.button', { host: explorerHost })}</button>
        {#if onlineCheck}
          <p class="muted">{t('verify.online.note', { host: onlineCheck.host })}</p>
          {#if [...onlineCheck.answers.values()].some((a) => a.kind === 'failed')}<p class="bad">{t('verify.online.failedSome', { host: onlineCheck.host })}</p>{/if}
        {/if}
      </section>
    {/if}
    {#if r.problems.length > 0 || wrong.length > 0}
      <section aria-labelledby="verify-problems">
        <h2 id="verify-problems">{t('verify.problems')}</h2>
        <ul class="problems">
          {#each r.problems as p, i (i)}<li>{problemText(p, whoOf(r))}</li>{/each}
          {#each wrong as height (height)}<li>{t('verify.online.mismatch', { n: height, host: onlineCheck?.host ?? '' })}</li>{/each}
        </ul>
      </section>
    {/if}

    {#if r.person}
      <section aria-labelledby="verify-integrity">
        <h2 id="verify-integrity">{t('verify.integrity')}</h2>
        <dl>
          {#if r.name}<dt>{t('verify.name')}</dt><dd>{r.name}</dd>{/if}
          <dt>{t('verify.person')}</dt><dd class="key">{npub(r.person)}</dd>
          {#if r.made !== null}<dt>{t('verify.made')}</dt><dd>{day(r.made)}</dd>{/if}
          {#if r.guardians.length > 0}<dt>{t('verify.guardians')}</dt><dd class="key">{r.guardians.map((g) => npub(g)).join(', ')}</dd>{/if}
        </dl>
        <h3>{t('verify.devices')}</h3>
        <ul class="devices">
          {#each r.devices as d (d.device)}
            <li>
              {#if d.labelConfirmed}
                <p class="title">{d.label ?? t('verify.deviceUnnamed')}{#if d.platform}{' · '}{d.platform}{/if}</p>
              {:else}
                <p class="title">{t('verify.labelNotConfirmed')}</p>
              {/if}
              <p class="key">{t('verify.deviceKey', { key: short(d.device) })}</p>
              {#if !d.attributed}<p class="bad">{t('verify.deviceNotLinked', { name: whoOf(r) })}</p>{/if}
              <p>{t('verify.chain', { count: d.length })}</p>
              {#if d.gaps.length > 0}<p class="bad">{t('verify.gaps', { list: d.gaps.join(', ') })}</p>{/if}
              {#if d.forks.length > 0}<p class="bad">{t('verify.forks', { list: d.forks.join(', ') })}</p>{/if}
              {#if d.cut !== null}<p>{d.cut === 0 ? t('verify.removedAtStart') : t('verify.removed', { n: d.cut })}</p>{/if}
              {#if d.removalPending}<p>{t('verify.removalPending')}</p>{/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if r.items.length > 0}
      <section aria-labelledby="verify-items">
        <h2 id="verify-items">{t('verify.items')}</h2>
        <ol class="items">
          {#each r.items as item (`${item.type}:${item.item}`)}
            {@const latest = item.versions[item.versions.length - 1]}
            <li class="item" class:failed={item.failed}>
              <p class="kind">{t(kindOf[item.type])}</p>
              {#if latest}
                <p class="state">
                  <span class:bad={latest.state === 'unlinked' || latest.state === 'refused'}>{stateText(latest, r)}</span>
                  {#if latest.state === 'confirmed'}<span class:bad={verdictFor(latest.anchor)?.kind === 'mismatch'}>{anchorLine(latest.anchor)}</span>{/if}
                  <span>{t('verify.signedOn', { date: day(latest.createdAt) })}</span>
                </p>
                {#if latest.state === 'confirmed' && anchorNote(latest.anchor)}<p class="state muted">{anchorNote(latest.anchor)}</p>{/if}
                {#if latest.state === 'pending'}<p class="state">{#each linkedText(latest.linkedBy, r) as line (line)}<span>{line}</span>{/each}</p>{/if}
              {/if}
              {#if item.current}
                {@render body(item.current)}
                <p class="ok">{t('verify.matches')}</p>
              {:else if item.withheld === 'all'}
                <p class="muted">{t('verify.withheld')}</p>
                <p class="muted">{t('verify.withheldNote')}</p>
              {:else if item.withheld === 'part'}
                <p class="bad">{t('verify.partWithheld')}</p>
              {/if}
              {#if item.failed}<p class="bad">{t('verify.itemFailed')}</p>{/if}
              {#if item.media.length > 0}
                <ul class="media">
                  {#each item.media as m (m.sha256)}
                    <li>
                      {#if photos.get(m.sha256)}<img src={photos.get(m.sha256)} alt={t('verify.photoAlt')} />{/if}
                      <p class={m.opens && m.tie !== 'unnamed' ? 'muted' : 'bad'}>{mediaText(m)}</p>
                    </li>
                  {/each}
                </ul>
              {/if}
              {#if item.versions.length > 1}
                <details class="earlier">
                  <summary>{t('verify.versions', { count: item.versions.length })}</summary>
                  <ol>
                    {#each [...item.versions].reverse() as v (v.id)}<li>{@render version(v, r)}</li>{/each}
                  </ol>
                </details>
              {/if}
            </li>
          {/each}
        </ol>
      </section>
    {/if}
  {/if}

  <section class="box" aria-labelledby="verify-proves">
    <h2 id="verify-proves">{t('verify.provesTitle')}</h2>
    <ul>
      <li>{t('verify.provesDate')}</li>
      <li>{t('verify.provesChain')}</li>
      <li>{t('verify.provesAuthor')}</li>
      <li>{t('verify.provesShown')}</li>
    </ul>
    <h2>{t('verify.notTitle')}</h2>
    <ul>
      <li>{t('verify.notHuman')}</li>
      <li>{t('verify.notName')}</li>
      <li>{t('verify.notMissing')}</li>
      <li>{t('verify.notLink')}</li>
      <li>{t('verify.notRemoval')}</li>
      <li>{t('verify.notLater')}</li>
    </ul>
  </section>
</main>

<style>
  .verify {
    max-width: 50rem;
    margin: 0 auto;
    padding: var(--gap);
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .pick {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.5rem;
    padding: min(var(--gap), 4vw);
    border: 2px dashed var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .pick.dragging {
    border-color: var(--accent);
  }
  .pick input {
    min-height: var(--target);
    min-width: 0;
    width: 100%;
    max-width: 100%;
  }
  .pick input::file-selector-button {
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .headline {
    margin-top: var(--gap);
  }
  .bad,
  .headline.bad {
    color: var(--danger);
  }
  .ok {
    color: var(--ok);
  }
  .muted {
    color: var(--text-muted);
  }
  .key {
    font-family: monospace;
    font-size: 0.875rem;
  }
  .devices,
  .items,
  .media,
  .turns,
  .earlier ol {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .devices li,
  .item {
    padding: 0.5rem 0.75rem;
    margin-bottom: 0.375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .item.failed {
    border-color: var(--danger);
  }
  .kind,
  .state {
    font-size: 0.875rem;
    color: var(--text-muted);
    margin: 0;
  }
  .state {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 1rem;
  }
  .title {
    font-weight: 600;
  }
  .text {
    white-space: pre-wrap;
  }
  .who {
    font-weight: 600;
  }
  .media img {
    max-width: 100%;
    max-height: 20rem;
    border-radius: var(--radius);
  }
  .earlier {
    margin-top: 0.5rem;
  }
  .earlier ol {
    padding-left: 1.5rem;
    border-left: 2px solid var(--border);
  }
  .box {
    margin-top: calc(var(--gap) * 2);
    padding: var(--gap);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .box h2 {
    font-size: 1.125rem;
  }
  .online {
    margin-top: var(--gap);
    margin-bottom: var(--gap);
  }
  .online select {
    margin-inline-start: 0.5rem;
    min-height: var(--target);
  }
</style>
