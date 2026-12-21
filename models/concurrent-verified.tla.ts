import { canPublish } from '../src/record-publication.ts';

type Phase = 'running' | 'claimed' | 'done' | 'stopped';
let older: Phase = 'running';
let newer: Phase = 'running';
let claimed = 0;
let stored = 0;

export function finish(ticket: 1 | 2) {
  const phase = ticket === 1 ? older : newer;
  if (phase !== 'running') return;
  const accepted = canPublish(ticket, claimed);
  if (accepted) claimed = ticket;
  if (ticket === 1) older = accepted ? 'claimed' : 'stopped';
  else newer = accepted ? 'claimed' : 'stopped';
}

export function publish(ticket: 1 | 2) {
  const phase = ticket === 1 ? older : newer;
  if (phase !== 'claimed') return;
  const accepted = canPublish(ticket, claimed);
  if (accepted) stored = ticket;
  if (ticket === 1) older = accepted ? 'done' : 'stopped';
  else newer = accepted ? 'done' : 'stopped';
}

export function interrupt(ticket: 1 | 2) {
  if (ticket === 1 && older !== 'done') older = 'stopped';
  if (ticket === 2 && newer !== 'done') newer = 'stopped';
}

export function newestPublishedWins() {
  if (newer === 'done') return stored === 2;
  if (older === 'done') return stored === 1;
  return stored === 0;
}

export function eligibleWriterCanFinish() {
  return canPublish(2, claimed) && canPublish(1, claimed) === (claimed !== 2);
}
