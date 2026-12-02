import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { createOutgoing, type OutgoingSession } from '../src/main/outgoing';
import { buildRaw, sendRaw } from '../src/main/smtp';
import { parseMessage } from '../src/main/parse';
import { buildDraft } from '../src/shared/compose';
import type { AccountConfig, FullMessage, OutgoingMessage } from '../src/shared/types';

// Utkast med bilagor som öppnas i skrivfönstret, sparas automatiskt och skickas.
// IMAP är en låtsasbrevlåda i minnet, SMTP en riktig smtp-server på localhost.

let smtp: SMTPServer;
let port = 0;
const received: Buffer[] = [];
let dir = '';

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mrmail-outgoing-'));
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS', 'AUTH'],
    logger: false,
    onData(stream, _session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        received.push(Buffer.concat(chunks));
        cb();
      });
    }
  });
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', () => resolve()));
  port = (smtp.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => smtp.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  received.length = 0;
});

const account = (): AccountConfig => ({
  id: 'nordljus',
  name: 'Nordljus',
  email: 'alex@nordljus.se',
  displayName: 'Alex Berg',
  provider: 'other' as AccountConfig['provider'],
  imap: { host: '127.0.0.1', port: 1, security: 'none' },
  smtp: { host: '127.0.0.1', port, security: 'none' },
  username: 'alex@nordljus.se',
  color: '#000',
  signature: ''
});

// Brevlåda i minnet som beter sig som IMAP: UID växer, borttaget är borta, cachen synkas när något läggs till.
function mailbox() {
  const folders = new Map<string, Map<number, Buffer>>([
    ['INBOX', new Map()],
    ['Drafts', new Map()],
    ['Sent', new Map()]
  ]);
  let next = 100;
  const cache = new Map<string, { accountId: string; folder: string; uid: number }>();
  const idFor = (folder: string, uid: number) => `nordljus|${folder}|1|${uid}`;
  const put = (folder: string, raw: Buffer) => {
    const uid = ++next;
    folders.get(folder)!.set(uid, raw);
    cache.set(idFor(folder, uid), { accountId: 'nordljus', folder, uid });
    return uid;
  };
  const session: OutgoingSession = {
    async fetchSource(path, uid) {
      const raw = folders.get(path)?.get(uid);
      if (!raw) throw new Error(`UID ${uid} finns inte i ${path}`);
      return raw;
    },
    async append(role, raw) {
      const path = role === 'drafts' ? 'Drafts' : role === 'sent' ? 'Sent' : 'INBOX';
      return { path, uid: put(path, raw) };
    },
    async searchHeader(path, header, value) {
      const out: number[] = [];
      for (const [uid, raw] of folders.get(path) ?? []) if (raw.toString('utf8').includes(`${header}: ${value}`)) out.push(uid);
      return out;
    },
    async deleteUids(path, uids) {
      for (const uid of uids) folders.get(path)?.delete(uid);
    },
    rolePath: (role) => (role === 'drafts' ? 'Drafts' : role === 'sent' ? 'Sent' : role === 'inbox' ? 'INBOX' : null),
    syncFolderNow: async () => undefined
  };
  const cfg = account();
  const out = createOutgoing({
    account: () => cfg,
    session: () => session,
    sessions: () => [{ accountId: 'nordljus', session }],
    getMessage: (id) => cache.get(id) ?? null,
    messageIdFor: (_a, path, uid) => (cache.has(idFor(path, uid)) ? idFor(path, uid) : null),
    deleteMessages: (ids) => ids.forEach((id) => cache.delete(id)),
    smtp: (c, raw, recipients) => sendRaw(c, 'x', raw, recipients),
    notifyChanged: () => undefined
  });
  // Som när ett mejl tas bort eller flyttas i ett annat fönster.
  const remove = (id: string) => {
    const m = cache.get(id)!;
    folders.get(m.folder)!.delete(m.uid);
    cache.delete(id);
  };
  const ids = (folder: string) => [...folders.get(folder)!.keys()].map((uid) => idFor(folder, uid));
  return { out, cfg, folders, cache, put, remove, ids, idFor, session };
}

// Som openMessage i appen: mejlet från servern, tolkat.
async function open(box: ReturnType<typeof mailbox>, id: string): Promise<FullMessage> {
  const m = box.cache.get(id)!;
  const p = await parseMessage(box.folders.get(m.folder)!.get(m.uid)!);
  return {
    id,
    accountId: m.accountId,
    folder: m.folder,
    uid: m.uid,
    subject: p.subject,
    from: p.from,
    to: p.to,
    cc: p.cc,
    date: p.date,
    preview: p.preview,
    seen: true,
    flagged: false,
    answered: false,
    hasAttachments: p.body.attachments.length > 0,
    messageId: p.messageId,
    body: { id, ...p.body }
  };
}

// Som outgoing() i Compose.tsx: fönstrets tillstånd blir ett mejl att spara eller skicka.
function fromWindow(d: ReturnType<typeof buildDraft>, text: string, draftKey?: string): OutgoingMessage {
  return {
    accountId: d.accountId,
    to: d.to,
    cc: d.cc,
    bcc: d.bcc,
    subject: d.subject,
    text,
    html: `<div>${text}</div>`,
    inReplyTo: d.inReplyTo,
    references: d.references,
    attachments: [],
    forwardOf: d.forwardOf,
    draftKey,
    draftOf: d.draftOf
  };
}

function pngs(n: number): { filename: string; path: string; size: number }[] {
  return Array.from({ length: n }, (_, i) => {
    const filename = `bild-${i + 1}.png`;
    const path = join(dir, filename);
    const content = Buffer.alloc(2048 + i * 100, i + 1);
    writeFileSync(path, content);
    return { filename, path, size: content.length };
  });
}

async function lastSent() {
  expect(received).toHaveLength(1);
  return simpleParser(received[0]);
}

async function draftAttachments(box: ReturnType<typeof mailbox>) {
  const ids = box.ids('Drafts');
  expect(ids).toHaveLength(1);
  return (await open(box, ids[0])).body.attachments.filter((a) => !a.inline).map((a) => a.filename);
}

describe('utkast med bilagor', () => {
  it('ett utkast från MCP som öppnas, ändras, sparas automatiskt och skickas behåller bilagorna', async () => {
    const box = mailbox();
    const files = pngs(11);
    // draft_email: utkastet sparas med filerna från disken.
    await box.out.saveDraft({ accountId: 'nordljus', to: 'kim@example.com', cc: '', bcc: '', subject: 'Offert till Nordljus', text: 'Hej!\n\nStycke ett.\n\nStycke två.', attachments: files });
    const [draftId] = box.ids('Drafts');
    // Användaren öppnar utkastet i Mr Mail.
    const d = buildDraft('draft', box.cfg, await open(box, draftId));
    expect(d.forwardAttachments).toHaveLength(11);
    // Han tar bort ett stycke. Efter tio sekunder sparas utkastet automatiskt.
    const key = await box.out.saveDraft(fromWindow(d, 'Hej!\n\nStycke ett.'));
    expect(box.cache.has(draftId)).toBe(false);
    expect(await draftAttachments(box)).toHaveLength(11);
    // Sedan trycker han Skicka.
    await box.out.send(fromWindow(d, 'Hej!\n\nStycke ett.', key));
    const sent = await lastSent();
    expect(sent.text).toContain('Stycke ett.');
    expect(sent.text).not.toContain('Stycke två.');
    expect(sent.attachments.map((a) => a.filename)).toEqual(files.map((f) => f.filename));
    expect(sent.attachments[10].content.length).toBe(files[10].size);
    expect(box.ids('Drafts')).toEqual([]);
  });

  it('två automatiska sparningar efter varandra tappar inte bilagorna i Utkast', async () => {
    const box = mailbox();
    await box.out.saveDraft({ accountId: 'nordljus', to: 'kim@example.com', cc: '', bcc: '', subject: 'Bilder', text: 'Hej', attachments: pngs(3) });
    const d = buildDraft('draft', box.cfg, await open(box, box.ids('Drafts')[0]));
    const key = await box.out.saveDraft(fromWindow(d, 'Hej igen'));
    await box.out.saveDraft(fromWindow(d, 'Hej en gång till', key));
    // Utkastet som ligger kvar (till exempel efter en omstart) har fortfarande bilagorna.
    expect(await draftAttachments(box)).toEqual(['bild-1.png', 'bild-2.png', 'bild-3.png']);
  });

  it('vidarebefordran behåller bilagorna när originalet tas bort medan fönstret är öppet', async () => {
    const box = mailbox();
    const cfg = box.cfg;
    const { raw } = await buildRaw(
      { ...cfg, email: 'karin@ex.se', displayName: 'Karin' },
      { to: 'alex@nordljus.se', cc: '', bcc: '', subject: 'Avtal', text: 'Här är avtalet.', attachments: [{ filename: 'avtal.pdf', content: Buffer.from('%PDF-1.4 avtal'), contentType: 'application/pdf' }] }
    );
    const orig = box.idFor('INBOX', box.put('INBOX', raw));
    const d = buildDraft('forward', cfg, await open(box, orig));
    const msg = { ...fromWindow(d, 'Se bifogat'), to: 'kim@example.com' };
    const key = await box.out.saveDraft(msg);
    box.remove(orig);
    await box.out.send({ ...msg, draftKey: key });
    expect((await lastSent()).attachments.map((a) => a.filename)).toEqual(['avtal.pdf']);
  });

  it('skickar inte utan bilagorna när de inte går att hämta', async () => {
    const box = mailbox();
    const { raw } = await buildRaw(
      { ...box.cfg, email: 'karin@ex.se' },
      { to: 'alex@nordljus.se', cc: '', bcc: '', subject: 'Avtal', text: 'x', attachments: [{ filename: 'avtal.pdf', content: Buffer.from('%PDF'), contentType: 'application/pdf' }] }
    );
    const orig = box.idFor('INBOX', box.put('INBOX', raw));
    const d = buildDraft('forward', box.cfg, await open(box, orig));
    box.remove(orig);
    await expect(box.out.send({ ...fromWindow(d, 'Se bifogat'), to: 'kim@example.com' })).rejects.toThrow(/bilagor/i);
    expect(received).toHaveLength(0);
  });

  it('skicka senare: bilagorna följer med fast utkastet tas bort direkt', async () => {
    const box = mailbox();
    await box.out.saveDraft({ accountId: 'nordljus', to: 'kim@example.com', cc: '', bcc: '', subject: 'Bilder', text: 'Hej', attachments: pngs(2) });
    const draftId = box.ids('Drafts')[0];
    const d = buildDraft('draft', box.cfg, await open(box, draftId));
    // Som queueSend: mejlet läggs i utkorgen, bilagorna sparas som filer och utkastet tas bort.
    const queued = await box.out.detachForwarded(fromWindow(d, 'Hej'), join(dir, 'utkorg-1'));
    expect(queued.forwardOf).toBeUndefined();
    await box.out.removeDraftVersions(queued, '', null);
    expect(box.ids('Drafts')).toEqual([]);
    // Senare, kanske efter en omstart: ett nytt objekt utan något i minnet.
    const later = createOutgoing({
      account: () => box.cfg,
      session: () => box.session,
      sessions: () => [{ accountId: 'nordljus', session: box.session }],
      getMessage: (id) => box.cache.get(id) ?? null,
      messageIdFor: () => null,
      deleteMessages: () => undefined,
      smtp: (c, raw, recipients) => sendRaw(c, 'x', raw, recipients),
      notifyChanged: () => undefined
    });
    await later.send(JSON.parse(JSON.stringify(queued)));
    expect((await lastSent()).attachments.map((a) => a.filename)).toEqual(['bild-1.png', 'bild-2.png']);
  });

  it('send_draft skickar utkastets bilagor', async () => {
    const box = mailbox();
    await box.out.saveDraft({ accountId: 'nordljus', to: 'kim@example.com', cc: '', bcc: '', subject: 'Bilder', text: 'Hej', attachments: pngs(2) });
    const draftId = box.ids('Drafts')[0];
    const d = buildDraft('draft', box.cfg, await open(box, draftId));
    await box.out.send({ ...fromWindow(d, 'Hej'), draftOf: draftId });
    expect((await lastSent()).attachments.map((a) => a.filename)).toEqual(['bild-1.png', 'bild-2.png']);
    expect(box.ids('Drafts')).toEqual([]);
  });
});
