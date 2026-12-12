// Intent: the age-band layer (spec 12 §5, layer 2). It sets vocabulary, sentence length and how many questions one turn may ask, one line per reading band.
// Failure modes it prevents: a young child given adult phrasing or a long list of questions; an older writer talked down to; a band being taken as a
// permission level (the 16+ band is shared by 16 and 17-year-olds and adults for wording only, and the safety layer, not this one, decides what is allowed).
// Experience it creates: each person is asked one clear question at a time in words that fit their age, so the AI feels like a patient listener.
export const ageVoice = {
  b7: 'Use familiar, concrete words and one very short question.',
  b11: 'Use short sentences and one concrete question.',
  b15: 'Ask one clear, open question. Give the writer space to choose what to describe.',
  adult: 'Use ordinary language. Ask at most one question at a time.',
};
