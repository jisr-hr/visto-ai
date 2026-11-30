import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ForgeEvent, RepoVisibility, WebhookReader, WebhookReading } from '../types.ts';
import { eventOf, MAX_ID_CHARS } from './events.ts';
import { isObject } from './http.ts';

function signedBy(secret: string, header: unknown, body: Buffer): boolean {
  if (typeof header !== 'string') return false;
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(body).digest('hex'));
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** An event of a repository GitHub does not mark public, read as ignored when the reader takes public repositories only. */
const PRIVATE: ForgeEvent = { kind: 'ignored', reason: 'private_repository' };

/**
 * How GitHub marks the payload's repository: public only when its `private` is exactly false, internal when its `visibility` says
 * so, and private otherwise, so a repository that does not say is never read as public. Absent when the payload names none.
 */
function visibilityOf(payload: unknown): RepoVisibility | undefined {
  if (!isObject(payload) || !isObject(payload.repository)) return undefined;
  if (payload.repository.private === false) return 'public';
  return payload.repository.visibility === 'internal' ? 'internal' : 'private';
}

/** `publicOnly` (open sign-in): every event read as something to handle, of a repository not marked public, reads as ignored. */
export function createGithubWebhookReader(secret: string, opts: { publicOnly?: boolean } = {}): WebhookReader {
  if (secret === '') throw new Error('empty_webhook_secret');
  return {
    read(headers, body): WebhookReading {
      if (!signedBy(secret, headers['x-hub-signature-256'], body)) return { ok: false, reason: 'bad_signature' };
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        return { ok: false, reason: 'not_json' };
      }
      const delivery = headers['x-github-delivery'];
      if (!nonEmpty(delivery) || delivery.length > MAX_ID_CHARS) return { ok: false, reason: 'no_delivery_id' };
      const name = headers['x-github-event'];
      if (!nonEmpty(name)) return { ok: false, reason: 'no_event_name' };
      const action = isObject(payload) && typeof payload.action === 'string' ? payload.action : null;
      const event = eventOf(name, payload);
      const visibility = visibilityOf(payload);
      const marked = visibility === undefined ? {} : { visibility };
      if (opts.publicOnly === true && event.kind !== 'ping' && event.kind !== 'ignored' && visibility !== 'public') {
        return { ok: true, delivery, name, action, event: PRIVATE, ...marked };
      }
      return { ok: true, delivery, name, action, event, ...marked };
    },
  };
}
