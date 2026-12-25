const maximumRecoveryNotes = 10;

export function recoveryNoteSummary(count: number): string {
  if (!Number.isSafeInteger(count) || count < 1 || count > maximumRecoveryNotes) {
    throw new RangeError('Recovery note count is out of bounds.');
  }
  return `This device has ${count} saved project recovery ${count === 1 ? 'note' : 'notes'}.`;
}

export function recoveryNoteActionLabel(index: number, count: number): string {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count)
    || count < 1 || count > maximumRecoveryNotes || index < 0 || index >= count) {
    throw new RangeError('Recovery note position is out of bounds.');
  }
  return count === 1
    ? 'Review saved project'
    : `Review saved project ${index + 1} of ${count}`;
}
