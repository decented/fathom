<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { itemKey, cryptoRng, newId, type SaveRequest, type Snapshot } from '../../core';
  import { SYSTEM_OCR, SYSTEM_OCR_ENDPOINT, type Execution, type Service } from '../../core/facts/connection';
  import {
    choice,
    readsCalendarSource,
    featureInputs,
    familyWhy,
    type ModelFeature,
    permitted,
    presetEndpoint,
    presetFor,
    presets,
    resolveChoice,
    verifiedEndpoint,
    type Account,
    type Choice,
    type Model,
    type Selection,
  } from '../../ai/models';
  import { projectedInput } from '../log/journal-input';
  import { journalPayload } from '../../ai/journal';
  import { isStyle } from '../style';
  import { settingsItem } from './requests';
  import { childAssignment, copyRemovals, copyUpdates, saveWithCopies, type CopyChange } from './child-models';
  import { canWriteOwn } from './child-vault';
  import { personNames } from '../person-names';
  import { childPolicy } from '../../ai/child-policy';
  import { childRoute, childWithheld, checkedHere, describe, mayConnect, modelSettings, refKey, selectionRequest, withheldSentences } from './model-access';
  import { checkTextModel, modelJob, testCard } from './model-client';
  import { localSettingsState } from './local-state.svelte';
  import { shell } from '../shell/shell.svelte';
  import { focusOnMount, focusWhen } from '../setup/focus';
  import { t, type MessageId } from '../t';
  const live = localSettingsState();
  const session = $derived(shell.snap.session);
  const owner = $derived(session?.profile.person ?? '');
  let childId = $state('');
  let childConsent = $state(false);
  const child = $derived(live.snapshot?.ledger.record.children.find(c=>c.pubkey===childId));
  let feature = $state<ModelFeature>('event_read');
  const featureNames = { event_read:'models.calendar', log_turn:'models.questions', entry_wrap:'models.wrap', transcribe:'models.transcribe' } as const;
  const settings = $derived(modelSettings(live.snapshot, owner, feature));
  const assigned = $derived(modelSettings(live.snapshot,child?.pubkey ?? owner,feature));
  function compatible(m: Model) {
    return feature === 'event_read' ? readsCalendarSource(m,'vision') || readsCalendarSource(m,'text') : m.capabilities.includes(featureInputs[feature]) || (featureInputs[feature]==='text' && !!m.probe);
  }
  let kind = $state<Execution>('cloud'),
    provider = $state('openai'),
    label = $state(''),
    address = $state(''),
    token = $state('');
  let auth = $state(false),
    editing = $state<Account | null>(null),
    form = $state(false);
  let nameField = $state<HTMLInputElement>(),
    addCancelled = $state(false);
  let busy = $state(false),
    status = $state<MessageId | null>(null),
    removing = $state(''),
    missed = $state('');
  const holders = $derived(removing && live.snapshot ? copyRemovals(live.snapshot, owner, removing) : []);
  let catalogues = $state.raw<Record<string, { revision: string; models: Model[] }>>({});
  let selectedAccount = $state(''),
    modelIndex = $state(''),
    search = $state('');
  let slot = $state<keyof Selection>('primary');
  let ready = $state.raw<Record<string, boolean>>({}),
    refresh = $state(0);
  const modality=$derived(feature==='event_read' ? undefined : featureInputs[feature]);
  const account = $derived(settings.accounts.find((a) => a.id === selectedAccount));
  const catalogue = $derived(
    account && catalogues[account.id]?.revision === account.revision ? (catalogues[account.id]?.models ?? []) : [],
  );
  const options = $derived(
    catalogue
      .map((model, index) => ({ model, index }))
      .filter(
        (o) =>
          compatible(o.model) &&
          account &&
          (!child || childRoute(choice(account,o.model),child.birth)) &&
          permitted(account.service, settings.family, settings.guardian, o.model.via) &&
          o.model.id.toLowerCase().includes(search.toLowerCase()),
      ),
  );
  // One plain sentence per reason a listed model, or a provider, is withheld (spec 12 §3).
  const withheld = $derived(
    account
      ? withheldSentences(
          catalogue.filter(compatible).flatMap((m) => {
            const reason =
              (child ? childWithheld(choice(account, m), child.birth) : null) ??
              (settings.family && account.service.kind === 'cloud' ? familyWhy(account.service.provider, m.via) : null);
            return reason ? [{ reason, name: presetFor(account.service.provider)?.name ?? '' }] : [];
          }),
        )
      : [],
  );
  function accountWhy(a: Account) {
    const reason = settings.family && a.service.kind === 'cloud' ? familyWhy(a.service.provider) : null;
    return reason ? withheldSentences([{ reason, name: presetFor(a.service.provider)?.name ?? '' }]) : [t('models.invalid')];
  }
  const familyWithheld = $derived(
    settings.family
      ? withheldSentences(presets.flatMap((p) => { const reason = familyWhy(p.id); return reason ? [{ reason, name: p.name }] : []; }))
      : [],
  );
  const selected = $derived(options.find((row) => String(row.index) === modelIndex)?.model);
  const preset = $derived(kind === 'cloud' ? presetFor(provider) : undefined);
  const needsKey = $derived(Boolean(preset) || (kind !== 'device' && auth));
  let offersSystemReader = $state(false);
  onMount(() => {
    offersSystemReader = 'TextDetector' in window;
  });
  const slots = ['primary', 'fallback'] as const;
  const controller = new AbortController();
  onDestroy(() => controller.abort());
  $effect(() => {
    const current = session,
      selection = assigned.selection,
      accounts = assigned.accounts;
    refresh;
    let active = true;
    ready = {};
    if (!child && current && selection)
      void (async () => {
        const result: Record<string, boolean> = {};
        for (const ref of [selection.primary, selection.fallback]) {
          if (!ref) continue;
          const a = resolveChoice(ref, accounts, settings.family, settings.guardian);
          if (a) result[refKey(ref)] = await checkedHere(current, ref, a, false,modality).catch(() => false);
        }
        if (active) ready = result;
      })();
    return () => {
      active = false;
    };
  });

  async function act(fn: () => Promise<void>) {
    if (busy || !session || shell.editsHeld || !settings.guardian) return;
    busy = true;
    status = null;
    missed = '';
    try {
      await fn();
    } catch {
      status = 'models.failed';
    } finally {
      busy = false;
    }
  }
  async function save(req: SaveRequest, snapshot: Snapshot | null = session?.snapshot() ?? null) {
    if (!session || session.closed || !settings.guardian || shell.editsHeld) throw new Error('Closed');
    if (!snapshot) throw new Error('Closed');
    const existing = [...snapshot.model.items.values()].find(
      (v) => v.vaultOwner === owner && v.type === req.content.type && v.item === req.content.item,
    );
    const factIds = existing?.result.state?.factIds ?? null;
    const result = await session
      .fathom()
      .saveMany([req], {
        expectedRecord: snapshot.ledger.record.eventId,
        expectedItems: [{ vaultOwner: owner, type: req.content.type, item: req.content.item, factIds }],
      });
    if (!result.ok) throw new Error('Save failed');
    status = 'models.saved';
  }
  const guards = (snap: Snapshot, requests: readonly SaveRequest[]) =>
    requests.map(({ content, vaultOwner }) => ({
      vaultOwner, item: content.item, type: content.type,
      factIds: snap.model.items.get(itemKey(vaultOwner, content.item, content.type))?.result.state?.factIds ?? null,
    }));
  /** A change to a connection reaches the copies children hold of it, in the same save. A child it can't reach is named, never dropped. */
  async function saveConnection(own: SaveRequest, changes: CopyChange[], snap: Snapshot, kept: MessageId) {
    const current = session;
    if (!current || current.closed || !settings.guardian || shell.editsHeld) throw new Error('Closed');
    const core = current.fathom();
    const result = await saveWithCopies(own, changes, (id) => canWriteOwn(core, snap, id), (requests) =>
      core.saveMany(requests, { expectedRecord: snap.ledger.record.eventId, expectedItems: guards(snap, requests) }));
    if (!result.ok) throw new Error('Save failed');
    status = 'models.saved';
    if (result.missed.length) missed = t(kept, { names: personNames(result.missed) });
  }
  async function removeAccount(a: Account) {
    const snap = live.snapshot;
    if (!snap) throw new Error('Closed');
    await saveConnection({ vaultOwner: owner, tierName: 'private', content: { type: 'connection', op: 'tombstone', item: a.id } },
      copyRemovals(snap, owner, a.id), snap, 'models.copyNotRemoved');
    removing = '';
  }
  function open(a?: Account) {
    form = true;
    editing = a ?? null;
    label = a?.label ?? '';
    token = '';
    status = null;
    auth = !!a?.service.token;
    kind = a?.service.kind ?? 'cloud';
    provider = a?.service.provider ?? 'openai';
    address = a?.service.endpoint ?? '';
    addCancelled = false;
    void tick().then(() => nameField?.focus());
  }
  function close() {
    form = false;
    token = '';
    editing = null;
  }
  /** Cancel gives the focus back to the button that opened the form: that connection's Edit, or Add connection. */
  async function cancelForm() {
    const edited = editing?.id;
    addCancelled = !edited;
    close();
    if (!edited) return;
    await tick();
    document.querySelector<HTMLElement>(`[data-edit="${edited}"]`)?.focus();
  }
  function changeLocation(next: Execution) {
    kind = next;
    address = '';
    token = '';
    auth = false;
    provider =
      kind === 'cloud' ? 'openai' : kind === 'device' ? (offersSystemReader ? SYSTEM_OCR : 'llama-cpp') : 'custom';
  }
  async function saveAccount() {
    const endpoint =
      provider === SYSTEM_OCR ? SYSTEM_OCR_ENDPOINT : preset ? presetEndpoint(preset) : address.trim().replace(/\/$/, '');
    const service: Service = { kind, provider, endpoint };
    if (needsKey) service.token = token.trim() || editing?.service.token || '';
    try {
      service.endpoint = verifiedEndpoint(service);
    } catch {
      status = 'models.invalid';
      return;
    }
    if (!session || !mayConnect(session, service) || !label.trim()) {
      status = 'models.invalid';
      return;
    }
    const item = editing?.id ?? newId(cryptoRng), set = { label: label.trim(), service };
    const request: SaveRequest = { vaultOwner: owner, tierName: 'private', content: { type: 'connection', item, op: editing ? 'edit' : 'create', set } };
    if (editing) {
      const snap = session.snapshot();
      if (!snap || modelSettings(snap, owner).accounts.find((a) => a.id === item)?.revision !== editing.revision) throw new Error('Connection changed');
      await saveConnection(request, copyUpdates(snap, owner, item, set), snap, 'models.copyNotUpdated');
    } else await save(request);
    selectedAccount = item;
    close();
  }
  async function loadModels(a: Account) {
    const current = session;
    if (!current) return;
    const stillAllowed = () =>
      current === shell.snap.session &&
      mayConnect(current, a.service) &&
      modelSettings(current.snapshot(), owner).accounts.some((v) => v.id === a.id && v.revision === a.revision);
    selectedAccount = a.id;
    modelIndex = '';
    search = '';
    catalogues = { ...catalogues, [a.id]: { revision: a.revision, models: [] } };
    const reply = await modelJob({ task: 'catalogue', service: a.service }, controller.signal, stillAllowed);
    if (!stillAllowed() || !('models' in reply)) throw new Error('Unavailable');
    catalogues = { ...catalogues, [a.id]: { revision: a.revision, models: reply.models } };
    status = reply.models.length ? 'models.loaded' : 'models.empty';
  }
  function preview(ref:Choice) {
    const snap=live.snapshot;
    if(!snap || !session || !child || (feature!=='entry_wrap' && feature!=='log_turn')) return '';
    const item=settingsItem(snap,child.pubkey);
    const style=item && snap.model.items.get(itemKey(child.pubkey,item,'settings'))?.result.state?.fields.style;
    const context=projectedInput(snap,child.pubkey,session.fathom(),session.profile.id,isStyle(style)?style:'captain','',[]);
    const model=ref.provider==='huggingface' && ref.via!=='auto' ? ref.model+':'+ref.via:ref.model;
    return JSON.stringify(journalPayload(feature,context,model,ref.provider==='anthropic'),null,2);
  }
  async function applyChild(snap: Snapshot, requests: SaveRequest[], source?:Account) {
    if (!session || !child || shell.editsHeld || session.closed) throw new Error('Closed');
    const result=await session.fathom().saveMany(requests,{expectedRecord:snap.ledger.record.eventId,expectedItems:[...(source ? [{vaultOwner:owner,item:source.id,type:'connection' as const,factIds:snap.model.items.get(itemKey(owner,source.id,'connection'))?.result.state?.factIds ?? null}] : []),...guards(snap,requests)]});
    if(!result.ok) throw new Error('Policy changed');
    status='models.saved';
  }
  async function assignSelection(value:Selection|null,snap:Snapshot,a?:Account) {
    if (!child) return save(selectionRequest(snap,owner,value,feature),snap);
    await applyChild(snap,childAssignment(snap,owner,child.pubkey,feature,value,a),a);
    childConsent=false;
  }
  async function preferences(event: SubmitEvent) {
    if(!live.snapshot || !child) return;
    const policy=childPolicy(live.snapshot,child.pubkey);
    if(!policy?.state) return;
    const data=new FormData(event.currentTarget as HTMLFormElement);
    const budget=Number(data.get('tokens'));
    if(!Number.isSafeInteger(budget) || budget<0) throw new Error('Invalid budget');
    await applyChild(live.snapshot,[{vaultOwner:child.pubkey,tierName:'own',content:{type:'child.policy',item:policy.id,op:'edit',set:{
      budget_tokens:budget,share_name:data.has('firstName'),share_age:data.has('exactAge') ? 'years':'band'
    }}}]);
  }
  async function assign(a: Account, m: Model) {
    const current = session;
    if (!current || !live.snapshot) return;
    const ref = choice(a, m);
    const stillAllowed = () => {
      if (current.closed || current !== shell.snap.session || shell.editsHeld) return false;
      const { accounts, family, guardian } = modelSettings(current.snapshot(), owner);
      return resolveChoice(ref, accounts, family, guardian)?.revision === a.revision;
    };
    if (!stillAllowed()) return;
    if (!compatible(m)) return;
    if (modality==='text' && !m.capabilities.includes('text')) {
      if(!await checkTextModel(a.service,m.id,m.via,controller.signal,stillAllowed)){status='models.noText';return;}
    }
    if (feature === 'event_read' && m.probe && !m.capabilities.includes('vision') && !m.capabilities.includes('text')) {
      const card = testCard();
      const result = await modelJob(
        { task: 'probe', service: a.service, model: m.id, via: m.via, jpeg: card.jpeg },
        controller.signal,
        stillAllowed,
      );
      if (!('text' in result) || result.text.trim() !== card.digits) {
        status = 'models.noImage';
        return;
      }
    }
    if (!stillAllowed()) return;
    const snap = current.snapshot()!;
    if (child && !childConsent) return;
    const previous = modelSettings(snap, child?.pubkey ?? owner, feature).selection;
    if (slot === 'fallback' && (!previous || refKey(previous.primary) === refKey(ref))) {
      status = 'models.different';
      return;
    }
    const next: Selection = slot === 'fallback' ? { primary: previous!.primary, fallback: ref } : { primary: ref };
    if (slot === 'primary' && previous?.fallback && refKey(ref) !== refKey(previous.fallback))
      next.fallback = previous.fallback;
    if (!child) await checkedHere(current, ref, a, true,modality);
    if (!stillAllowed()) return;
    await assignSelection(next,snap,a);
    refresh++;
  }
</script>

<svelte:head><title>{t('models.title')}</title></svelte:head>
<h1 tabindex="-1" use:focusOnMount>{t('models.title')}</h1>
{#if settings.guardian}
<fieldset disabled={busy || shell.editsHeld}>
  <legend>{t('models.accounts')}</legend>
  {#each settings.accounts as a (a.id)}
    <div class="account">
      <strong>{a.label}</strong><bdi>{a.service.endpoint}</bdi>
      {#if permitted(a.service,settings.family,settings.guardian)}
        <button type="button" onclick={()=>void act(()=>loadModels(a))}>{t('models.load',{name:a.label})}</button>
      {:else}{#each accountWhy(a) as sentence}<p>{sentence}</p>{/each}{/if}
      <button type="button" data-edit={a.id} onclick={()=>open(a)}>{t('common.edit')}</button>
      <button type="button" onclick={()=>removing=a.id}>{t('common.remove')}</button>
      {#if removing===a.id}
        <p>{t('models.removeNote',{name:a.label})}</p>
        {#if holders.length}<p>{t('models.removeCopies',{names:personNames(holders)})}</p>{/if}
        <button type="button" onclick={()=>void act(()=>removeAccount(a))}>{t('models.confirmRemove')}</button>
        <button type="button" onclick={()=>removing=''}>{t('common.cancel')}</button>
      {/if}
    </div>
  {/each}
  {#each settings.legacy as name}<p>{t('models.legacy',{name})}</p>{/each}
  {#if !form}<button type="button" use:focusWhen={addCancelled} onclick={()=>open()}>{t('models.add')}</button>
  {:else}
    <form onsubmit={(e)=>{e.preventDefault(); void act(saveAccount);}}>
      <label>{t('models.name')}<input required maxlength="80" bind:this={nameField} bind:value={label}/></label>
      <label>{t('models.location')}<select aria-label={t('models.location')} value={kind} disabled={!!editing} onchange={(e)=>changeLocation(e.currentTarget.value as Execution)}>
        <option value="cloud">{t('models.cloud')}</option><option value="lan">{t('models.lan')}</option><option value="device">{t('models.device')}</option>
      </select></label>
      {#if kind==='cloud'}
        <label>{t('models.provider')}<select aria-label={t('models.provider')} bind:value={provider} disabled={!!editing} onchange={()=>{token='';auth=false;address='';}}>
          {#each presets as p}<option value={p.id} disabled={settings.family && familyWhy(p.id) !== null}>{p.name}</option>{/each}
          <option value="custom">{t('models.custom')}</option>
        </select></label>
        {#each familyWithheld as sentence}<p class="help">{sentence}</p>{/each}
        {#if provider==='groq'}<p class="help">{t('models.groqAccount')}</p>{/if}
      {/if}
      {#if kind === 'device'}
        <label>{t('models.runtime')}<select aria-label={t('models.runtime')} bind:value={provider} disabled={!!editing}>
          {#if offersSystemReader || provider === SYSTEM_OCR}<option value={SYSTEM_OCR}>{t('models.systemReader')}</option>{/if}
          <option value="llama-cpp">{t('models.localServer')}</option>
        </select></label>
      {/if}
      {#if provider === SYSTEM_OCR}<p>{t('models.systemHelp')}</p>
      {:else if preset}<p><bdi>{presetEndpoint(preset)}</bdi></p>
      {:else}
        <p class="help">{t(kind==='device' ? 'models.deviceHelp' : kind==='lan' ? 'models.lanHelp' : 'models.customHelp')}</p>
        <label>{t('models.address')}<input type="url" required disabled={!!editing} bind:value={address}/></label>
        {#if kind!=='device'}<label><input type="checkbox" bind:checked={auth}/>{t('models.auth')}</label>{/if}
      {/if}
      {#if needsKey}<label>{t(editing?.service.token ? 'models.replaceKey' : 'models.key')}<input type="password" autocomplete="off" maxlength="8192" required={!editing?.service.token} bind:value={token}/></label>{/if}
      <button type="submit">{t('common.save')}</button><button type="button" onclick={() => void cancelForm()}>{t('common.cancel')}</button>
    </form>
  {/if}
</fieldset>
<h2>{t('models.features')}</h2>
<fieldset disabled={busy || shell.editsHeld}>
  <legend>{t(featureNames[feature])}</legend>
  {#if live.snapshot?.ledger.record.children.length}
    <label>{t('models.whose')}<select aria-label={t('models.whose')} bind:value={childId} onchange={()=>{childConsent=false;modelIndex='';slot='primary';if(childId && feature==='event_read')feature='log_turn';}}>
      <option value="">{t('models.mine')}</option>{#each live.snapshot.ledger.record.children as member}<option value={member.pubkey}>{member.name}</option>{/each}
    </select></label>
  {/if}
  <label>{t('models.feature')}<select aria-label={t('models.feature')} bind:value={feature} onchange={()=>{modelIndex='';slot='primary';search='';status=null;}}>
    {#each Object.entries(featureNames).filter(([id])=>!child || id!=='event_read') as [id,name]}<option value={id}>{t(name)}</option>{/each}
  </select></label>
  {#if assigned.selection}
    {#each slots as which}
      {@const ref = which==='primary' ? assigned.selection.primary : assigned.selection.fallback}
      {#if ref}<div><strong>{t(which==='primary' ? 'models.primary':'models.fallback')}</strong> <bdi>{describe(ref,assigned.accounts)}</bdi>
        {#if child && (feature==='log_turn' || feature==='entry_wrap')}<details><summary>{t('models.previewChild',{name:child.name})}</summary><pre>{preview(ref)}</pre></details>{/if}
        {#if !child && !ready[refKey(ref)]}<span>{t('models.reconnect')}</span>{/if}</div>{/if}
    {/each}
    {#if assigned.selection.fallback}<button onclick={()=>void act(()=>assignSelection({primary:assigned.selection!.primary},live.snapshot!))}>{t('models.clearFallback')}</button>{/if}
    <button onclick={()=>void act(()=>assignSelection(null,live.snapshot!))}>{t(feature === 'event_read' ? 'models.offAction' : 'models.offFeature')}</button>
  {:else}<p>{t(feature === 'event_read' ? 'models.off' : 'models.featureOff')}</p>{/if}
  {#if catalogue.length && account}
    <label>{t('common.search')}<input type="search" bind:value={search} oninput={()=>modelIndex=''}/></label>
    <label>{t('models.pick',{name:account.label})}<select aria-label={t('models.pick',{name:account.label})} bind:value={modelIndex}>
      <option value="">{t('models.choose')}</option>
      {#each options as row}<option value={String(row.index)}>{row.model.id} · {row.model.via === 'direct' ? t('models.direct') : row.model.via === 'auto' ? t('models.auto') : row.model.via} · {t(feature === 'transcribe' ? 'models.supportsAudio' : feature !== 'event_read' ? 'models.supportsWriting' : row.model.capabilities.includes('vision') ? row.model.capabilities.includes('text') ? 'models.textAndImage' : 'models.vision' : row.model.capabilities.includes('text') ? 'models.supportsText' : 'models.needsTest')}</option>{/each}
    </select></label>
    {#each withheld as sentence}<p class="help">{sentence}</p>{/each}
    <label>{t('models.useAs')}<select aria-label={t('models.useAs')} bind:value={slot}><option value="primary">{t('models.primary')}</option><option value="fallback" disabled={!assigned.selection}>{t('models.fallback')}</option></select></label>
    {#if selected}
      <p><bdi>{describe(choice(account,selected),settings.accounts)}</bdi></p>
      {#if modality==='text' && !selected.capabilities.includes('text')}<p>{t('models.probeTextHelp')}</p>{/if}
      {#if feature === 'event_read' && !selected.capabilities.includes('vision') && !selected.capabilities.includes('text')}<p>{t('models.probeHelp')}</p>{/if}
      {#if child}<label><input type="checkbox" bind:checked={childConsent}/>{t('models.childConsent',{name:child.name})}</label>{/if}
      <button disabled={!!child && !childConsent} onclick={()=>void act(()=>assign(account!,selected!))}>{t(feature !== 'event_read' || selected.capabilities.includes('vision') || selected.capabilities.includes('text') ? 'models.assign' : 'models.testAssign')}</button>
    {/if}
  {:else}<p>{t('models.start')}</p>{/if}
</fieldset>
{#if child && assigned.child?.state}
  {#key assigned.child.state.factIds.at(-1)}
    <form onsubmit={(e)=>{e.preventDefault();void act(()=>preferences(e));}}>
      <fieldset disabled={busy || shell.editsHeld}><legend>{t('models.childPreferences',{name:child.name})}</legend>
        <label>{t('models.budget')}<input name="tokens" type="number" min="0" step="1" required value={assigned.child.budget}/></label>
        <label><input name="firstName" type="checkbox" checked={assigned.child.fields.share_name===true}/>{t('models.firstName')}</label>
        <label><input name="exactAge" type="checkbox" checked={assigned.child.fields.share_age==='years'}/>{t('models.exactAge')}</label>
        <button>{t('common.save')}</button>
      </fieldset>
    </form>
  {/key}
{/if}
<p role="status" aria-live="polite">{busy ? t('common.loading') : status ? t(status) : ''}{#if missed && !busy}{' '}{missed}{/if}</p>
{/if}
<style>
  fieldset { min-width:0; }
  pre { white-space:pre-wrap; overflow-wrap:anywhere; }
  label,.account,bdi { display:block; overflow-wrap:anywhere; }
  label,.account { margin-block:.8rem; }
  select,input:not([type=checkbox]) { display:block; width:100%; min-height:44px; }
  button { min-height:44px; margin:.25rem .25rem .25rem 0; }
</style>
