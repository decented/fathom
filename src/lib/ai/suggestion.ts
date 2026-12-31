/**
 * A structured reply read as spec 12 §4 says: one that isn't what was asked for is dropped, with no message to the person. Null means drop it. Only the reading goes in `read`;
 * a failed request is raised outside it and keeps its message.
 */
export function suggestion<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    // Nothing from the reply is logged: it can quote what the person wrote.
    console.debug('A suggestion was dropped: not in the form asked for');
    return null;
  }
}
