import type { FindingReadout } from '../application/reconciliation-service.js';

/**
 * The owner's readout of one reconciliation finding in `list_approvals`
 * (owner request 2026-11-18): enough to decide without guessing — what SIM-G
 * found, which record, who and when, what changed as far as SIM-G can tell,
 * and exactly what approving or declining does. Never the record's body:
 * `fetch_record` returns that under the normal read policy.
 */

const providerNames = { notion: 'Notion', drive: 'Google Drive' } as const;

const operationWords: Readonly<Record<string, string>> = {
  persist_knowledge: 'a create',
  update_record: 'an update',
  append_to_record: 'an append',
  delete_record: 'a delete',
};

const markerWords = {
  create: 'a create',
  update: 'an update',
  append: 'an append',
  trash: 'a delete',
  adopt: 'an adoption',
  other: 'a change',
} as const;

function when(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function by(name: string | undefined): string {
  return name === undefined ? '' : ` by ${name}`;
}

export function findingReadoutBody(readout: FindingReadout) {
  const { finding, record } = readout;
  const provider = providerNames[finding.provider];
  const location =
    record.state === 'present'
      ? (record.canonicalLocation.displayPath ?? finding.rootRef)
      : finding.rootRef;

  const whatSimGFound =
    finding.kind === 'unmanaged'
      ? `A record in ${provider} (${location}) that SIM-G did not create and does not manage: it carries none of SIM-G's markers. Usually someone added it directly in ${provider}.`
      : finding.kind === 'drifted'
        ? `A record in ${provider} (${location}) that SIM-G manages, whose text no longer matches what SIM-G last wrote: it was edited outside SIM-G.`
        : `A record in ${provider} (${location}) whose marker names a SIM-G change that SIM-G has no record of. This usually means it was written in the window lost when the gateway's database was restored from a backup.`;

  let whatChanged: string;
  if (record.state === 'missing') {
    whatChanged = `The record is no longer in ${provider}, or it is in the trash. There is nothing left to adopt.`;
  } else if (record.state === 'unavailable') {
    whatChanged = `SIM-G could not read the record's details from ${provider} just now. Ask again shortly.`;
  } else {
    const created = `Created ${when(record.createdAt)}${by(record.createdBy)}.`;
    const edited = `Last edited ${when(record.lastEditedAt)}${by(record.lastEditedBy)}.`;
    const write = readout.lastGatewayWrite;
    const gateway =
      write === undefined
        ? ''
        : write.operation !== undefined && write.at !== undefined
          ? ` SIM-G last wrote it with ${operationWords[write.operation] ?? 'a change'} at ${when(write.at)}.`
          : ` SIM-G's marker on it is from ${markerWords[write.kind]}.`;
    const limit =
      finding.kind === 'unmanaged'
        ? ' SIM-G has no earlier version of it to compare with.'
        : ' SIM-G keeps only a fingerprint of what it wrote, never a copy, so it cannot show the earlier text; fetch_record shows the text as it is now.';
    whatChanged = `${created} ${edited}${gateway}${limit}`;
  }

  const ifApproved =
    record.state === 'missing'
      ? 'Nothing is adopted; SIM-G closes the finding as superseded.'
      : finding.kind === 'unmanaged'
        ? `SIM-G accepts the record exactly as it is now and starts managing it, so ChatGPT can update, append to or delete it through SIM-G later. SIM-G writes only its marker ${finding.provider === 'notion' ? 'properties' : 'app properties'}; the title and text are not changed. If the record changes before you confirm, nothing is adopted. Needs your browser confirmation.`
        : 'SIM-G accepts the text as it is now as correct and records its fingerprint, so later SIM-G edits build on it. The text is not changed. If the record changes before you confirm, nothing is adopted. Needs your browser confirmation.';
  const ifDeclined =
    finding.kind === 'unmanaged'
      ? "The finding closes and nothing in the record changes. SIM-G will not flag this version again, but will if the record changes. It stays unmanaged: SIM-G still won't change it until it is adopted."
      : 'The finding closes and nothing in the record changes. SIM-G will not flag this version again, but will if the record changes.';

  return {
    findingId: finding.id,
    kind: finding.kind,
    provider: finding.provider,
    rootRef: finding.rootRef,
    location,
    detectedAt: finding.firstDetectedAt.toISOString(),
    record:
      record.state === 'present'
        ? {
            status: 'present' as const,
            ...(readout.brainRecordId === undefined
              ? {}
              : { brainRecordId: readout.brainRecordId }),
            title: record.title,
            ...(record.link === undefined ? {} : { link: record.link }),
            createdAt: record.createdAt.toISOString(),
            ...(record.createdBy === undefined
              ? {}
              : { createdBy: record.createdBy }),
            lastEditedAt: record.lastEditedAt.toISOString(),
            ...(record.lastEditedBy === undefined
              ? {}
              : { lastEditedBy: record.lastEditedBy }),
          }
        : { status: record.state },
    ...(readout.lastGatewayWrite === undefined
      ? {}
      : {
          lastGatewayWrite: {
            kind: readout.lastGatewayWrite.kind,
            ...(readout.lastGatewayWrite.operation === undefined
              ? {}
              : { operation: readout.lastGatewayWrite.operation }),
            ...(readout.lastGatewayWrite.at === undefined
              ? {}
              : { at: readout.lastGatewayWrite.at.toISOString() }),
          },
        }),
    whatSimGFound,
    whatChanged,
    ifApproved,
    ifDeclined,
    beforeDeciding:
      readout.brainRecordId === undefined
        ? 'Show the owner this readout and the link, if any, before asking for a decision.'
        : 'Show the owner this readout and the link, then call fetch_record with brainRecordId and show the current text before asking for a decision.',
  };
}
