import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FileNameTaken, FilePlaceUnknown } from '../platform/saved-file';
import { fileProblem } from './file-problem';
import { t } from './t';

describe('a save that was refused because the chosen file already exists', () => {
  it('asks for a new name, and leaves every other failure to the screen', () => {
    const id = fileProblem(new FileNameTaken(), 'backup.problem.failed');
    expect(t(id)).toBe("A file with that name is already there, and Fathom won't replace it. Save again and choose a new name.");
    expect(t(fileProblem(new FilePlaceUnknown(), 'backup.problem.failed'))).toBe('Fathom could not check whether a file is already there, so it saved nothing. Save again and choose another folder.');
    for (const other of [new Error('File operation could not complete'), undefined, 'NameTaken']) expect(fileProblem(other, 'backup.problem.failed')).toBe('backup.problem.failed');
  });
  it('is said by every screen that saves a file', () => {
    for (const [file, otherwise] of [['backup/ExportPanel', 'backup.problem.failed'], ['proof/ProofExport', 'proof.problem.failed'], ['calendar/CalendarScreen', 'calendar.exportFailed']]) {
      expect(readFileSync(`src/lib/ui/${file}.svelte`, 'utf8')).toContain(`fileProblem(e, '${otherwise}')`);
    }
  });
});
