type Batch = {
  success: boolean;
  partial: boolean;
  candidates: number;
  recorded: number;
  reported: string[];
  loaded: (file: string) => boolean;
  hasFailure: () => boolean;
};

export function batchStatus(batch: Batch) {
  const loaded = batch.reported.every(batch.loaded);
  const complete = batch.partial || batch.reported.length === batch.candidates;
  if (!batch.success) {
    return loaded && complete && batch.hasFailure() ? 'failed' : 'unusable';
  }
  if (!loaded || batch.recorded !== batch.reported.length) {
    return 'mismatch';
  }
  return complete ? 'passed' : 'missing';
}

export function noAffectedTests(
  success: boolean,
  partial: boolean,
  recorded: number,
  reportExists: () => boolean,
  noTestsMessage: () => boolean,
) {
  return success && partial && !reportExists() && recorded === 0 && noTestsMessage();
}
