import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { AccountConfig, FolderRole, OutgoingAttachment, OutgoingMessage } from '../shared/types';
import { t } from '../shared/i18n';
import { buildRaw, type OutgoingPart } from './smtp';
import { parseMessage } from './parse';

// Utkast och sändning, utan Electron, så att flödet går att prova med en låtsasserver.
// Varje svarsfönster har en nyckel i rubriken X-Brevlada-Draft (fast namn, äldre utkast känns igen), så att en ny version
// ersätter den förra och utkastet försvinner när mejlet skickas.
export const DRAFT_HEADER = 'X-Brevlada-Draft';

export interface OutgoingSession {
  fetchSource(path: string, uid: number): Promise<Buffer>;
  append(role: FolderRole, raw: Buffer, flags: string[]): Promise<{ path: string; uid?: number } | null>;
  searchHeader(path: string, header: string, value: string): Promise<number[]>;
  deleteUids(path: string, uids: number[]): Promise<unknown>;
  rolePath(role: FolderRole): string | null;
  syncFolderNow(path: string): Promise<unknown>;
}

export interface OutgoingDeps {
  account(id: string): AccountConfig;
  session(id: string): OutgoingSession;
  // Alla anslutna konton, för att hitta utkastversioner via rubriken.
  sessions(): { accountId: string; session: OutgoingSession }[];
  getMessage(id: string): { accountId: string; folder: string; uid: number } | null;
  messageIdFor(accountId: string, path: string, uid: number): string | null;
  deleteMessages(ids: string[]): void;
  smtp(cfg: AccountConfig, raw: Buffer, recipients: string[]): Promise<unknown>;
  notifyChanged(): void;
}

export interface DraftVersion {
  accountId: string;
  path: string;
  uid: number;
}

// Bilagor som hämtats från ett mejl som vidarebefordras eller ett utkast som öppnats. Hålls kvar i minnet,
// eftersom källan kan försvinna medan fönstret är öppet: ett öppnat utkast tas bort så fort första nya versionen
// sparas, och ett vidarebefordrat mejl kan arkiveras eller slängas.
const FORWARD_CACHE_BYTES = 256 * 1024 * 1024;

function safeFileName(name: string): string {
  return basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 180) || 'bilaga';
}

function freePath(dir: string, name: string): string {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let p = join(dir, name);
  for (let i = 2; existsSync(p); i++) p = join(dir, `${stem} (${i})${ext}`);
  return p;
}

export function createOutgoing(deps: OutgoingDeps) {
  const draftVersions = new Map<string, DraftVersion[]>();
  const consumedDrafts = new Set<string>();
  const forwarded = new Map<string, { parts: OutgoingPart[]; bytes: number }>();

  async function removeDraftVersions(msg: OutgoingMessage, key: string, keep: { accountId: string; path: string; uid?: number } | null) {
    const old = key ? (draftVersions.get(key) ?? []) : [];
    const targets = [...old];
    if (msg.draftOf && !consumedDrafts.has(msg.draftOf)) {
      const src = deps.getMessage(msg.draftOf);
      if (src) targets.push({ accountId: src.accountId, path: src.folder, uid: src.uid });
    }
    // Versioner som inte hann registreras (till exempel om servern saknar UIDPLUS) hittas via rubriken.
    if (key) {
      for (const { accountId, session: s } of deps.sessions()) {
        const drafts = s.rolePath('drafts');
        if (!drafts) continue;
        const uids = await s.searchHeader(drafts, DRAFT_HEADER, key).catch(() => [] as number[]);
        for (const uid of uids) if (!targets.some((t) => t.accountId === accountId && t.path === drafts && t.uid === uid)) targets.push({ accountId, path: drafts, uid });
      }
    }
    // Utan UIDPLUS saknas UID för den nya versionen. UID växer alltid, så den högsta i mappen är den nya.
    if (keep && keep.uid === undefined) {
      const k = keep;
      const same = targets.filter((t) => t.accountId === k.accountId && t.path === k.path).map((t) => t.uid);
      keep = { ...k, uid: same.length ? Math.max(...same) : undefined };
    }
    const kept = keep;
    const safe = targets.filter((t) => !(kept && t.accountId === kept.accountId && t.path === kept.path && t.uid === kept.uid));
    const byFolder = new Map<string, { accountId: string; path: string; uids: number[] }>();
    for (const t of safe) {
      const k = `${t.accountId}|${t.path}`;
      const e = byFolder.get(k) ?? { accountId: t.accountId, path: t.path, uids: [] };
      e.uids.push(t.uid);
      byFolder.set(k, e);
    }
    const connected = new Map(deps.sessions().map((x) => [x.accountId, x.session]));
    for (const e of byFolder.values()) {
      const s = connected.get(e.accountId);
      if (!s) continue;
      await s.deleteUids(e.path, e.uids);
      deps.deleteMessages(e.uids.map((uid) => deps.messageIdFor(e.accountId, e.path, uid)).filter((x): x is string => !!x));
    }
    if (msg.draftOf) consumedDrafts.add(msg.draftOf);
    if (key) {
      if (keep?.uid !== undefined) draftVersions.set(key, [{ accountId: keep.accountId, path: keep.path, uid: keep.uid }]);
      else draftVersions.delete(key);
    }
    if (byFolder.size) deps.notifyChanged();
  }

  // Ett mejl på servern ändras aldrig under samma UID, så det som hämtats en gång gäller.
  // Finns källan inte längre och inget är sparat skickas ingenting: hellre ett fel än ett mejl utan bilagor.
  async function forwardedParts(id: string): Promise<OutgoingPart[]> {
    const hit = forwarded.get(id);
    if (hit) {
      forwarded.delete(id);
      forwarded.set(id, hit);
      return hit.parts;
    }
    const src = deps.getMessage(id);
    if (!src) throw new Error(t('Bilagorna som ska följa med mejlet går inte att hämta längre. Lägg till dem igen.'));
    const source = await deps.session(src.accountId).fetchSource(src.folder, src.uid);
    const parsed = await parseMessage(source);
    const parts: OutgoingPart[] = [];
    let bytes = 0;
    for (const att of parsed.parsed.attachments ?? []) {
      const inline = att.contentDisposition === 'inline' && att.cid;
      if (inline) continue;
      parts.push({ filename: att.filename || 'bilaga', content: att.content, contentType: att.contentType });
      bytes += att.content.length;
    }
    forwarded.set(id, { parts, bytes });
    let total = 0;
    for (const e of forwarded.values()) total += e.bytes;
    for (const [k, e] of forwarded) {
      if (total <= FORWARD_CACHE_BYTES || k === id) break;
      forwarded.delete(k);
      total -= e.bytes;
    }
    return parts;
  }

  // Mejl som ska vänta i utkorgen får sina hämtade bilagor som filer, så att de finns kvar även om källan
  // tas bort (utkastet tas bort direkt vid Skicka senare) eller appen startas om innan mejlet går.
  async function detachForwarded(msg: OutgoingMessage, dir: string): Promise<OutgoingMessage> {
    if (!msg.forwardOf) return msg;
    const parts = await forwardedParts(msg.forwardOf);
    const files: OutgoingAttachment[] = [];
    if (parts.length) mkdirSync(dir, { recursive: true });
    for (const p of parts) {
      const content = p.content ?? Buffer.alloc(0);
      const path = freePath(dir, safeFileName(p.filename));
      writeFileSync(path, content);
      files.push({ filename: p.filename, path, size: content.length });
    }
    return { ...msg, attachments: [...msg.attachments, ...files], forwardOf: undefined };
  }

  async function parts(msg: OutgoingMessage): Promise<OutgoingPart[]> {
    const out: OutgoingPart[] = msg.attachments.map((a) => ({ filename: a.filename, path: a.path }));
    if (msg.forwardOf) out.push(...(await forwardedParts(msg.forwardOf)));
    return out;
  }

  // Sparar en ny version av utkastet och tar bort de föregående. Ger fönstrets nyckel.
  async function saveDraft(msg: OutgoingMessage): Promise<string> {
    const cfg = deps.account(msg.accountId);
    const s = deps.session(msg.accountId);
    const attachments = await parts(msg);
    const key = msg.draftKey || `${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`;
    const { raw } = await buildRaw(cfg, { ...msg, attachments, headers: { [DRAFT_HEADER]: key } }, { draft: true });
    const res = await s.append('drafts', raw, ['\\Draft', '\\Seen']);
    if (!res) throw new Error(t('Kontot saknar mappen {folder}.', { folder: t('Utkast') }));
    // Den nya versionen ligger på servern, ta bort de föregående.
    await removeDraftVersions(msg, key, { accountId: cfg.id, path: res.path, uid: res.uid });
    void s.syncFolderNow(res.path).catch(() => undefined);
    return key;
  }

  // Skickar med SMTP och tar bort utkasten. Ger det färdiga mejlet, så att det kan läggas i Skickat.
  async function send(msg: OutgoingMessage, onDraftError?: (e: any) => void): Promise<{ cfg: AccountConfig; raw: Buffer }> {
    const cfg = deps.account(msg.accountId);
    deps.session(msg.accountId);
    const attachments = await parts(msg);
    const { raw, recipients } = await buildRaw(cfg, { ...msg, attachments });
    await deps.smtp(cfg, raw, recipients);
    if (msg.forwardOf) forwarded.delete(msg.forwardOf);
    await removeDraftVersions(msg, msg.draftKey ?? '', null).catch((e) => onDraftError?.(e));
    return { cfg, raw };
  }

  return {
    saveDraft,
    send,
    removeDraftVersions,
    detachForwarded,
    latestDraft: (key: string): DraftVersion | undefined => draftVersions.get(key)?.[0]
  };
}
