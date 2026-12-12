// Intent: the task layer (spec 12 §5, layer 4): one fixed instruction and reply shape per task (`log_turn`, `entry_wrap`), plus the rule for the concern
// marker. Only the current task asks for structured output.
// Failure modes it prevents: free text where the app needs JSON; suggested project or to-do ids that were never supplied; over-long replies; a concern
// marker set on an adult's writing (the reply is checked in code as well, and a malformed reply is refused with a plain failure message); suggestions treated as if the person had
// agreed to them, since a returned suggestion never authorises a save or a tick.
// Experience it creates: a guided turn is one short follow-up question or a clear finish, and the summary at the end is the person's own facts, for them to keep or discard.
export const journalTasks = {
  log_turn:
    'Reply in the UI language with JSON only. Use {"say":string,"done":boolean,"suggest_links":[],"suggest_ticks":[],"concern":null}. Ask one follow-up, or set done when the writer has finished. Use only project and to-do IDs supplied in context. Limit say to 1200 characters.',
  entry_wrap:
    'Reply in the UI language with JSON only. Use {"title":string,"summary":string,"suggest_links":[],"suggest_ticks":[],"concern":null}. Use the writer’s own facts. Suggest a title of up to 80 characters and a summary of up to 2000. Use only supplied project and to-do IDs.',
};
export const concernRule =
  'For a child, concern may instead be {"note":string} with at most 500 characters. Leave concern null when there is no concern.';
