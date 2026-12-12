# Poster reading

Calendar capture works by hand in every profile that can create an event. A guardian can enable assisted reading under Settings → Model connections. Save a named connection, choose **Find models**, then assign a primary reader for calendar capture. A second model on the same account can be the fallback. An entry with unknown image support must read a generated number card before it can be assigned. A hosted provider may bill for this test.

## Where the image goes

The model name and the execution destination are separate. A downloaded model can run in a vision-capable llama.cpp server on the phone. Enter its trusted HTTPS loopback API address including the API path. For a household server, use its trusted HTTPS private IP address and add a bearer token if the server requires one. Both servers must permit the app origin through CORS and offer a compatible model catalogue and chat API. Where the platform exposes a working built-in text recogniser, Fathom can use that recogniser offline without a server, download or account.

Hosted services use the guardian’s account. On Hugging Face the list includes available serving routes for each model. With automatic routing, the routing service chooses who serves the request. With a pinned route the selected provider is part of the request. OpenRouter is labelled as automatic. The profile's provider restrictions apply to each choice, including the fallback. A custom server is administered by its operator, who controls any onward processing.

The trial includes presets for OpenAI, Anthropic, Gemini, GroqCloud, Mistral, xAI, Hugging Face, OpenRouter, DeepInfra, DeepSeek, Together AI, Fireworks AI, Cerebras and Cohere. A preset gives access to the service’s catalogue. Photos require an image-capable model. Posts require a model whose catalogue declares text support. Enterprise deployments that require IAM request signing, interactive OAuth or a deployment-specific catalogue have no dedicated adapter in this trial.

A tap on **Read with** checks whether the chosen model can read the current source. For a photo it receives a re-encoded JPEG. For a pasted post or a page the guardian has fetched, it receives the text visible in the capture form. Editing that text cancels a pending read and clears its fallback offer. Built-in text recognition accepts photos only. Model servers also receive the locale and time zone. The provider sees the request and its connection metadata. Fathom omits the original filename, embedded metadata, profile history and audience. After failure the guardian can read the poster manually or tap the named fallback. Suggested fields and the event audience are reviewed before saving. Keeping the source privately has its own control.

## Backup and reconnect

Encrypted profile connections hold the credential and its endpoint together. Encrypted feature settings reference a connection, model and route. A restored device can list a saved account’s models with its restored credentials. It must confirm each model on that device before sending a poster. Reinstall a missing local runtime or choose another compatible model. A legacy authenticated connection whose routing fields were edited needs a fresh connection. A key from its previous address is never sent to a new one.

Calendar capture is the first feature using this registry. The other registered inputs are text for guided questions and entry summaries and audio for transcription. Assignments are independent per feature.

## Journal and voice

A guardian can assign separate models for guided questions, summaries and voice transcription. The primary and fallback each show the selected model and its processing location. The child’s profile applies the same route permissions to both. When a request fails, the writing or recording stays in the editor. Using the displayed fallback takes another tap.

A writer can inspect the text request before sending it. The preview includes the conversation, the writer’s projects and due tasks, and eligible calendar event titles. Optional first-name and age settings come from the guardian. A proposed summary has its own field. Accepting a transcript adds text to the original recording.

Before a child starts AI journaling, the editor explains that saving an entry can also send a short concern note to their guardians. Its encrypted draft is retained independently of accepting a suggested summary. Saving the entry rechecks that the feature is enabled. In shared-device mode a copy is encrypted for each locally registered guardian profile with a current device binding. When that profile opens, Fathom checks the family, both device bindings, the signed note and its matching journal entry before filing it. This delivery works without an internet connection or an external signer. Repeated delivery produces one marker for that entry.

The AI connection as a whole, its preset data and its known gaps are described in `m6-ai.md`.
