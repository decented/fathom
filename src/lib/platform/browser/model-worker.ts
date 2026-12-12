import { modelList, transcriptionEndpoint, validModelId, verifiedEndpoint, type Model } from '../../ai/models';
import { journalPayload, type JournalTask, type JournalInput } from '../../ai/journal';
import { postBody, posterBody } from '../../ai/poster';
import { isPlainObject } from '../../core/facts/content';
import { SYSTEM_OCR, type Service } from '../../core/facts/connection';

export type ModelJob =
  | { task: 'catalogue'; service: Service }
  | { task: 'poster'; service: Service; model: string; via: string; jpeg: string; locale: string; zone: string }
  | { task: 'post'; service: Service; model: string; via: string; source: string; locale: string; zone: string }
  | { task: 'journal'; feature: JournalTask; input: JournalInput; service: Service; model: string; via: string }
  | { task: 'transcribe'; clip: Blob; service: Service; model: string; via: string }
  | { task:'probe-text'; service:Service; model:string; via:string; challenge:string }
  | { task: 'probe'; service: Service; model: string; via: string; jpeg: string };
export type ModelReply = { models: Model[] } | { text: string; tokens?: number };

async function readJson(response: Response, limit: number): Promise<unknown> {
  if (!response.ok || response.redirected || !response.body) throw new Error('Service unavailable');
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let size = 0,
    text = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return JSON.parse(text + decoder.decode());
      size += part.value.length;
      if (size > limit) throw new Error('Reply too large');
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

export async function runModelJob(job: ModelJob, fetcher: typeof fetch): Promise<ModelReply> {
  const { service } = job,
    base = verifiedEndpoint(service);
  if (service.provider === SYSTEM_OCR) throw new Error('Local runtime only');
  const headers: Record<string, string> = {};
  if (service.token) headers.Authorization = 'Bearer ' + service.token;
  if (service.provider === 'anthropic') {
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
    headers['anthropic-version'] = '2023-06-01';
    headers['x-api-key'] = service.token!;
    delete headers.Authorization;
  }
  const init: RequestInit = {
    headers,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    mode: 'cors',
  };
  if (job.task === 'catalogue') {
    const address =
      service.provider === 'cohere' ? new URL('/v1/models?endpoint=chat&page_size=1000', base).href : base + '/models';
    const raw = await readJson(await fetcher(address, init), 12_000_000);
    if (service.provider === 'cohere' && isPlainObject(raw) && Array.isArray(raw.models)) {
      return {
        models: modelList(
          { data: raw.models.filter((m) => isPlainObject(m) && !m.is_deprecated).map((m) => ({ id: m.name })) },
          service.provider,
        ),
      };
    }
    return {
      models: modelList(service.provider === 'together' && Array.isArray(raw) ? { data: raw } : raw, service.provider),
    };
  }
  if (!['post', 'poster', 'probe', 'journal', 'transcribe', 'probe-text'].includes(job.task) || !validModelId(job.model) || !/^[a-z0-9-]{1,80}$/.test(job.via))
    throw new Error('Invalid selection');
  const hf = service.provider === 'huggingface';
  if (
    hf
      ? job.model.includes(':') || job.via === 'direct'
      : job.via !== (service.provider === 'openrouter' ? 'auto' : 'direct')
  )
    throw new Error('Unknown route');
  const model = hf && job.via !== 'auto' ? job.model + ':' + job.via : job.model;
  if (job.task === 'transcribe') {
    if (!(job.clip instanceof Blob) || !job.clip.size || job.clip.size > 25_000_000) throw new Error('Audio unavailable');
    const format = job.clip.type.toLowerCase().split(';')[0]!;
    const ext: Record<string,string> = {'audio/webm':'webm','audio/mp4':'m4a','audio/mpeg':'mp3','audio/ogg':'ogg','audio/wav':'wav','audio/x-wav':'wav','audio/flac':'flac'};
    if (!Object.hasOwn(ext,format) || !transcriptionEndpoint(service.provider))
      throw new Error('Unsupported transcription');
    const form = new FormData();
    form.set('model',model);
    form.set('file',job.clip,'recording.'+ext[format]);
    const raw = await readJson(await fetcher(base+'/audio/transcriptions', {...init, method:'POST', body:form}),256_000);
    if (!isPlainObject(raw) || typeof raw.text !== 'string' || !raw.text.trim() || raw.text.length > 10_000)
      throw new Error('Unreadable transcript');
    return {text:raw.text};
  }
  const anthropic = service.provider === 'anthropic';
  const payload = job.task === 'journal'
    ? journalPayload(job.feature,job.input,model,anthropic)
    : job.task === 'probe-text' ? textProbe(job.challenge,model,anthropic) : capturePayload(job,model,anthropic);
  const raw = await readJson(
    await fetcher(base + (anthropic ? '/messages' : '/chat/completions'), {
      ...init,
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    256_000,
  );
  if (!isPlainObject(raw)) throw new Error('Unexpected response');
  const content =
    anthropic && Array.isArray(raw.content)
      ? raw.content.find((b) => isPlainObject(b) && b.type === 'text')?.text
      : Array.isArray(raw.choices)
        ? raw.choices[0]?.message?.content
        : null;
  if (typeof content !== 'string' || content.length > 65536) throw new Error('Unexpected response');
  if (job.task === 'journal' && isPlainObject(raw.usage)) {
    const { total_tokens, input_tokens, output_tokens } = raw.usage;
    const tokens = typeof total_tokens === 'number' ? total_tokens :
      typeof input_tokens === 'number' && typeof output_tokens === 'number' ? input_tokens + output_tokens : NaN;
    if (Number.isSafeInteger(tokens) && tokens >= 0) return {text:content,tokens};
  }
  return { text: content };
}


function capturePayload(job: Extract<ModelJob,{task:'post'|'poster'|'probe'}>, model: string, anthropic: boolean) {
  const locale = job.task === 'probe' ? 'en' : job.locale;
  const zone = job.task === 'probe' ? 'UTC' : job.zone;
  const body = job.task === 'post' ? postBody(model,job.source,locale,zone) : posterBody(model,job.jpeg,locale,zone);
  if (job.task === 'probe') body.messages[0]!.content = 'Read the four digits in the test image. Return only those digits.';
  if (!anthropic) return body;
  const content = job.task === 'post' ? body.messages[1]!.content : [
    {type:'text',text:job.task === 'probe' ? 'Read the image.' : JSON.stringify({locale:job.locale,time_zone:job.zone})},
    {type:'image',source:{type:'base64',media_type:'image/jpeg',data:job.jpeg.slice(job.jpeg.indexOf(',')+1)}},
  ];
  return {model,max_tokens:2048,system:body.messages[0]!.content,messages:[{role:'user',content}]};
}

function textProbe(challenge:string,model:string,anthropic:boolean) {
  if(!/^[a-f0-9]{12}$/.test(challenge)) throw Error('Invalid challenge');
  const messages=[{role:'user',content:'Repeat these characters exactly. '+challenge}];
  return anthropic ? {model,max_tokens:32,messages} : {model,messages};
}
