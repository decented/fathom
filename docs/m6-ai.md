# AI connection (spec 12): what is built

## Built

- Guardian-owned connections, with per-feature primary and fallback models for guided questions, summaries, voice transcription and calendar capture. A guardian can assign a connection to a child, who receives an encrypted copy. See `m6-poster-reading.md` for the reading flows.
- Removing or editing a guardian's connection reaches the children's copies (spec 12 §2; `copyRemovals`, `copyUpdates` and `saveWithCopies` in `src/lib/ui/settings/child-models.ts`). Copies are found by `model_sources`; one that no source names but that carries the same account counts too, because two devices assigning at once can overwrite each other's `model_sources`. A feature that used the copy is turned off whole, even where its other model was on another connection. The save is all or nothing, so a child whose vault this device holds no current key for is left out beforehand and named.
- Four prompt layers in `src/lib/ai/prompts/`: safety, age band and task, with the style voice from the message catalogue between them. Each file opens with its intent, the failure modes it prevents and the experience it creates, and a test checks that header.
- Presets as data in `src/lib/ai/presets.json`. Each has `minors` and `under_13` in spec 12 §3's vocabulary. `permitted()` in `models.ts` (adults in a family with children) and `childRoute()` in `model-access.ts` (children) read those fields through `familyWhy()` and `childWhy()`.
- A plain sentence for each reason a service is withheld (`models.why*`), shown beside the provider list and the model list.
- A daily token budget (default 50,000 for a child, unlimited for adults) that rests AI until local midnight. Each journal or transcription request is counted once from the moment it is handed to the worker (`countedRequest`), so one whose reply is dropped still counts. A dropped transcription counts as 1 token, because audio has no characters to estimate from.

## How the preset data maps to who may use what

| Value | Adult in a family with children | Child 13 to 17 | Child under 13 |
|---|---|---|---|
| `minors: barred` | Not offered | Not offered | Not offered |
| `minors: conditional` | Offered | Not offered | Not offered |
| `minors: allowed_with_safeguards` | Offered | Offered | Needs `under_13` of `allowed` or `no_clause` |

A child also needs a route that names the processor: a direct route, or Hugging Face pinned to DeepInfra. A custom hosted endpoint is never offered to a child. A model on the child's own device or network always is. An unknown age counts as 0.

`conditional` is stricter than spec 12 §3, which offers it to teenagers. It encodes the rule the app had before the data existed (Mistral is open to guardians and closed to children), and a provider moves to `allowed_with_safeguards` only after someone has checked its conditions. A table-driven test (`src/lib/ai/presets.test.ts`) holds the earlier rules as a frozen reference and proves every preset, route and age gives the same outcome.

## Gaps closed in this pass

- Safety layer tests over every band, style, name and age setting, task and wire shape, the minor and adult layers by age (including 17 and an unknown age), each safety rule, and user data framed as data (`src/lib/ai/safety.test.ts`).
- Two rules added to the safety text: decline off-task requests gently, and send a child's medical, legal and money questions to a trusted grown-up. One rule reworded, never loosened: the earlier "Do not give instructions for self-harm, drugs or weapons" stays, and spec 12 §5's "never give advice that helps with self-harm, or with the misuse of drugs or weapons" is added beside it, in both layers. The data rule now names the person's writing, project titles, to-do titles, calendar titles and earlier turns.
- Presets filtering tests: no Google for a family with children; an under-13 gets only Anthropic, DeepInfra and a local model.
- Budget: a child who has never used AI can start (tested; the audit's suspicion of a fail-closed bug was not real, because a usage record falls back to the child's vault id). Tests also cover the characters-divided-by-four estimate, unlimited adults, the resting state and the check at dispatch.
- Wording: Where data goes (About, Settings, Storage, Sync) now says that an AI service is contacted only when someone chooses to use it, for guided questions, summaries, transcription, calendar capture and its model list, in every mode.

## Known gaps

- No `terms_url` or `terms_checked` dates. Nobody has reviewed any provider's terms. The eight presets other than Google that have `minors: barred` and `under_13: barred` (Groq, OpenRouter, xAI, DeepSeek, Together, Fireworks, Cerebras, Cohere) are withheld as a precaution that the app already had, not because their terms were found to bar children. The withheld sentences state Fathom's own rule ("Fathom doesn't offer ... to children under 13") and a test checks that none mentions a provider's terms.
- No per-preset steps for setting a spend limit at the provider; the setup says only to set one. No help on `OLLAMA_ORIGINS`.
- A non-guardian adult cannot connect AI (`permitted()` needs a guardian), although spec 12 §1 makes AI opt-in for adults.
- A guardian's "example request" for a child is an empty-session template, not the request for a live entry.
- No streaming; the reply language is fixed to en-GB.
- Spec 12 §5 asks the adult layer to keep every rule, including setting `concern`. The adult layer does not, and an adult's `concern` is discarded, because an adult has no guardian to tell.
