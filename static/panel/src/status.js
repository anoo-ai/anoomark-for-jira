// The panel's status banner belongs to the labels' state it was written for.
// Once that state changes (a newer action here, a fix proposed through Rovo,
// someone else approving), the old banner is stale and goes away.

export function fingerprint(s) {
  return s && Array.isArray(s.labels)
    ? JSON.stringify(s.labels.map((l) => [l.name, l.sha, l.status, l.review ? l.review.status : null]))
    : '';
}

export function keepMessage(msg, next) {
  return msg && msg.fp !== undefined && msg.fp === fingerprint(next) ? msg : null;
}
